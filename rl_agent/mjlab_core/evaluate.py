"""Headless rollout evaluator for any mjlab + rsl_rl task (feedforward or recurrent).

Rates are over finished episodes only: an episode still running when the
rollout stops has neither fallen nor timed out yet. The rollout always runs
past one full episode length so every environment finishes at least once and
time-outs (survived episodes) are counted.
"""
import argparse
import importlib
import json
import math
import pathlib
import sys
import time
from dataclasses import asdict

import torch
from rsl_rl.runners import OnPolicyRunner

import mjlab.tasks  # noqa: F401
from mjlab.envs import ManagerBasedRlEnv
from mjlab.rl import RslRlVecEnvWrapper
from mjlab.tasks.registry import load_env_cfg, load_rl_cfg, load_runner_cls
from mjlab.utils.torch import configure_torch_backends

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)
from mjlab_core import stage_settings  # noqa: E402


def set_fallen_probability(env_cfg, probability):
    """Pin the share of episodes that start knocked over.

    Tasks with a ``fallen_reset_probability`` curriculum would overwrite the
    value on every reset, so that curriculum term is dropped too.
    """
    reset = (env_cfg.events or {}).get("reset_base")
    if reset is None or "fallen_probability" not in (reset.params or {}):
        raise ValueError("this task has no fallen_probability reset to override")
    reset.params["fallen_probability"] = float(probability)
    if env_cfg.curriculum:
        env_cfg.curriculum.pop("fallen_reset_probability", None)


EPISODE_METRIC_PREFIX = "Episode_Metrics/"


def accumulate_episode_metrics(env_log, n_done, sums, counts):
    """Fold one step's ``Episode_Metrics/<name>`` log entries into running sums.

    mjlab logs each metric as the mean over the envs that reset this step, so
    weight it by ``n_done`` to get a per-episode mean over the whole rollout.
    """
    if not isinstance(env_log, dict) or n_done <= 0:
        return
    for k, v in env_log.items():
        if not k.startswith(EPISODE_METRIC_PREFIX):
            continue
        if isinstance(v, torch.Tensor):
            if v.numel() != 1:
                continue
            v = float(v)
        if not isinstance(v, (int, float)) or not math.isfinite(float(v)):
            continue
        name = k[len(EPISODE_METRIC_PREFIX):]
        sums[name] = sums.get(name, 0.0) + float(v) * n_done
        counts[name] = counts.get(name, 0) + n_done


class EpisodeCounters:
    """Per-episode counts a robot plugin reads off the env, e.g. gates crossed.

    ``counters`` maps a name to ``fn(raw_env) -> Tensor[num_envs] | None``, the
    count each env has accumulated in its current episode. Call ``record``
    right after ``env.step``, while finished envs still hold their episode's
    count. ``summary`` gives ``<name>_total`` over every finished episode and
    ``<name>_last<window>`` over the most recent ``window`` (all, if fewer).
    """

    def __init__(self, counters=None, window=30):
        self.counters = dict(counters or {})
        self.window = int(window)
        self.values = {name: [] for name in self.counters}

    def record(self, raw_env, done):
        if not self.counters or not bool(done.any()):
            return
        for name, fn in self.counters.items():
            counts = fn(raw_env)
            if counts is None:
                continue
            for v in counts[done].detach().cpu().tolist():
                if math.isfinite(float(v)):
                    self.values[name].append(float(v))

    def summary(self):
        out = {}
        for name, vals in self.values.items():
            if not vals:
                continue
            out[f"{name}_total"] = int(round(sum(vals)))
            out[f"{name}_last{self.window}"] = int(round(sum(vals[-self.window:])))
        return out


def make_trackers(raw_env, factories):
    """Build a robot plugin's episode trackers for this env.

    Each factory is ``fn(raw_env) -> tracker | None`` (None: the task has nothing
    to track). A tracker has ``step(done)``, called right after every
    ``env.step``, and ``summary() -> dict`` of finite JSON numbers.
    """
    trackers = []
    for factory in factories or ():
        tracker = factory(raw_env)
        if tracker is not None:
            trackers.append(tracker)
    return trackers


def tracker_summary(trackers):
    out = {}
    for tracker in trackers:
        for key, value in (tracker.summary() or {}).items():
            if isinstance(value, (int, float)) and math.isfinite(float(value)):
                out[key] = value
    return out


def episode_metric_means(sums, counts):
    """``{"<name>_per_episode": mean}`` for each metric seen in a finished episode."""
    return {f"{name}_per_episode": sums[name] / counts[name] for name in sums if counts.get(name)}


def summarize(done_returns, done_lengths, falls, timeouts, running):
    finished = len(done_returns)
    return {
        "episodes": finished,
        "falls": falls,
        "timeouts": timeouts,
        "still_running": running,
        "fall_rate": falls / finished if finished else None,
        "mean_return": sum(done_returns) / finished if finished else None,
        "mean_episode_length": sum(done_lengths) / finished if finished else None,
        "mean_reward_per_step": sum(done_returns) / max(sum(done_lengths), 1),
    }


class TraceRecorder:
    """Samples per-episode trajectories and goal-gate stretches for Insights."""

    def __init__(self, raw_env, max_envs=12, max_traces=2500, stride=2):
        self._raw = raw_env
        self._n = min(int(raw_env.num_envs), int(max_envs))
        self._max_traces = int(max_traces)
        self._stride = max(1, int(stride))
        self._robot = raw_env.scene["robot"]
        self._origins = raw_env.scene.env_origins[:self._n, :3]
        self._buffers = [[] for _ in range(self._n)]
        self._gate_pts_local = None
        self._g_count = 0
        self.traces = []

    def _ensure_gates(self):
        if self._gate_pts_local is not None:
            return True
        cache = getattr(self._raw, "_jetracer_goal_cache", None)
        if cache is None:
            return False
        env_pts = cache[0][:self._n, :, :2] - self._origins[:, None, :2]
        self._gate_pts_local = env_pts.detach().cpu().tolist()
        self._g_count = len(self._gate_pts_local[0]) if self._gate_pts_local else 0
        return self._g_count > 0

    @staticmethod
    def _format_pts(pts):
        return ",".join(f"[{p[0]:.3f},{p[1]:.3f},{p[2]:.3f}]" for p in pts)

    def before_step(self, step):
        if len(self.traces) >= self._max_traces:
            return None, None
        pre_pos = (self._robot.data.root_link_pos_w[:self._n, :3] - self._origins).detach().cpu().tolist()
        ng = getattr(self._raw, "_jetracer_next_goal", None)
        pre_goal = ng[:self._n].detach().cpu().tolist() if ng is not None else None
        if step == 1 or step % self._stride == 0:
            for e in range(self._n):
                self._buffers[e].append(pre_pos[e])
        return pre_pos, pre_goal

    def after_step(self, pre_pos, pre_goal, returns_n, done_n, timed_out_n):
        if pre_pos is None or len(self.traces) >= self._max_traces:
            return
        has_gates = self._ensure_gates()
        ng = getattr(self._raw, "_jetracer_next_goal", None)
        post_goal = ng[:self._n].detach().cpu().tolist() if (has_gates and ng is not None) else None
        ep_len = self._raw.episode_length_buf[:self._n].detach().cpu().tolist()

        for e in range(self._n):
            if len(self.traces) >= self._max_traces:
                break
            if done_n[e]:
                buf = self._buffers[e]
                if not buf or buf[-1] is not pre_pos[e]:
                    buf.append(pre_pos[e])
                if len(buf) >= 2:
                    if not timed_out_n[e]:
                        doc = {
                            "type": "has failed - crash",
                            "score": round(float(returns_n[e]), 4),
                            "position_history": self._format_pts(buf),
                        }
                        if has_gates and pre_goal is not None:
                            g_idx = int(pre_goal[e]) % self._g_count
                            doc["extra_data"] = {
                                "car": {
                                    "current_goal": f"Goal-{g_idx + 1}",
                                    "location_x": round(float(pre_pos[e][0]), 4),
                                    "location_z": round(float(pre_pos[e][1]), 4),
                                }
                            }
                        self.traces.append(doc)
                    else:
                        self.traces.append({
                            "type": "timeout",
                            "score": round(float(returns_n[e]), 4),
                            "position_history": self._format_pts(buf),
                        })
                self._buffers[e] = []
            elif (
                has_gates
                and pre_goal is not None
                and post_goal is not None
                and ep_len[e] > 1
                and post_goal[e] == (pre_goal[e] + 1) % self._g_count
            ):
                buf = self._buffers[e]
                if not buf or buf[-1] is not pre_pos[e]:
                    buf.append(pre_pos[e])
                if len(buf) >= 2:
                    g_idx = int(pre_goal[e]) % self._g_count
                    gxy = self._gate_pts_local[e][g_idx]
                    self.traces.append({
                        "type": "has succeeded",
                        "score": round(float(returns_n[e]), 4),
                        "position_history": self._format_pts(buf),
                        "extra_data": {
                            "car": {
                                "current_goal": f"Goal-{g_idx + 1}",
                                "location_x": round(float(gxy[0]), 4),
                                "location_z": round(float(gxy[1]), 4),
                            }
                        },
                    })
                self._buffers[e] = [pre_pos[e]]


class EvalClipRecorder:
    """Writes periodic ``clip_<step>.mp4`` + ``.gif`` bursts during an EVAL rollout."""

    def __init__(self, raw_env, video_dir, *, clip_interval=500, clip_seconds=5.0,
                 stop_on_done=False):
        from media import Media, clean_partials, font, label
        self._raw = raw_env
        self._dir = pathlib.Path(video_dir)
        self._dir.mkdir(parents=True, exist_ok=True)
        self._interval = max(1, int(clip_interval))
        self._fps = max(1, round(1.0 / float(raw_env.step_dt)))
        self._clip_frames = max(1, round(float(clip_seconds) * self._fps))
        self._stop_on_done = bool(stop_on_done)
        self._font = font(28)
        self._Media = Media
        self._clean = clean_partials
        self._label = label
        self._active = None
        self._active_out = None
        self._active_text = ""
        self._active_frames = 0
        self._next_step = 1

    def _finish(self):
        if self._active is not None:
            out = self._active_out
            frames = self._active_frames
            self._active.__exit__(None, None, None)
            self._active = None
            self._active_out = None
            self._active_frames = 0
            print(f"rendered eval clip {out}: {frames} frames", flush=True)

    def on_step(self, step, done0):
        if self._active is None and step >= self._next_step:
            start_step = step - 1
            out = self._dir / f"clip_{start_step}.mp4"
            self._clean(out)
            self._active_out = out
            self._active_text = f"eval · step {start_step}"
            self._active_frames = 0
            self._active = self._Media(out, self._fps)
            self._active.__enter__()
            self._next_step = start_step + 1 + self._interval
        if self._active is None:
            return
        if self._stop_on_done and done0 and self._active_frames > 0:
            self._finish()
            return
        self._active.add(self._label(self._raw.render(), self._active_text, self._font))
        self._active_frames += 1
        if self._active_frames >= self._clip_frames or (self._stop_on_done and done0):
            self._finish()

    def close(self):
        self._finish()


EVAL_PROGRESS_PREFIX = "EVAL_PROGRESS "


def _rollout_payload(task_id, checkpoint, num_envs, steps, episode_steps, fallen_probability,
                     settings, dt, done_returns, done_lengths, falls, timeouts, started_at,
                     episode_metrics=None):
    return {
        **(episode_metrics or {}),
        "task_id": task_id,
        "checkpoint": str(checkpoint),
        "num_envs": num_envs,
        "steps": steps,
        "episode_steps": episode_steps or None,
        "fallen_probability": fallen_probability,
        "stage_settings": settings or None,
        "control_dt": float(dt) if dt is not None else None,
        **summarize(done_returns, done_lengths, falls, timeouts, num_envs),
        "wall_seconds": round(time.time() - started_at, 1),
    }


def evaluate(task_id, checkpoint, num_envs, steps, device, register_modules=(), fallen_probability=None,
             extra_metrics=None, on_progress=None, progress_interval_s=3.0, traces_out=None,
             video_dir=None, clip_interval=500, clip_seconds=5.0, stop_on_done=False,
             camera=None, clip_size=(640, 480), log_dir=None, episode_counters=None,
             episode_trackers=None):
    """``extra_metrics(env_cfg, runner, device) -> dict`` adds robot-specific
    metrics (e.g. OpenBeni's jump trials) from the loaded checkpoint.
    ``episode_counters`` (see ``EpisodeCounters``) adds per-episode count totals.
    ``episode_trackers`` (see ``make_trackers``) see every step of this rollout."""
    for mod in register_modules:
        importlib.import_module(mod)
    configure_torch_backends()
    env_cfg = load_env_cfg(task_id, play=False)
    env_cfg.scene.num_envs = num_envs
    if fallen_probability is not None:
        set_fallen_probability(env_cfg, fallen_probability)
    settings = stage_settings.from_env()
    stage_settings.apply(env_cfg, settings)
    if video_dir:
        env_cfg.viewer.width, env_cfg.viewer.height = clip_size
        env_cfg.viewer.max_extra_envs = 0
        if camera:
            env_cfg.viewer.distance = camera["distance"]
            env_cfg.viewer.elevation = camera["elevation"]
    agent_cfg = load_rl_cfg(task_id)
    render_mode = "rgb_array" if video_dir else None
    env = RslRlVecEnvWrapper(ManagerBasedRlEnv(cfg=env_cfg, device=device, render_mode=render_mode),
                             clip_actions=agent_cfg.clip_actions)
    episode_steps = int(getattr(env.unwrapped, "max_episode_length", 0) or 0)
    steps = max(steps, episode_steps + 1)
    try:
        from jetracer_mujoco.sac_awac import SacInferenceRunner, is_sac_checkpoint
    except ImportError:
        is_sac_checkpoint = None
    if is_sac_checkpoint is not None and is_sac_checkpoint(checkpoint):
        runner = SacInferenceRunner(env, device=device)
    else:
        runner_cls = load_runner_cls(task_id) or OnPolicyRunner
        runner = runner_cls(env, asdict(agent_cfg), device=device)
    runner.load(str(checkpoint), map_location=device)
    policy = runner.get_inference_policy(device=device)

    returns = torch.zeros(num_envs, device=device)
    lengths = torch.zeros(num_envs, device=device)
    done_returns, done_lengths = [], []
    falls = timeouts = 0
    start = time.time()
    last_emit = start
    rollout_pct_cap = 50.0 if extra_metrics is not None else 100.0
    dt = getattr(env.unwrapped, "step_dt", None)
    recorder = TraceRecorder(env.unwrapped) if traces_out else None
    clip_recorder = (
        EvalClipRecorder(env.unwrapped, video_dir, clip_interval=clip_interval,
                         clip_seconds=clip_seconds, stop_on_done=stop_on_done)
        if video_dir else None
    )
    writer = None
    if log_dir:
        pathlib.Path(log_dir).mkdir(parents=True, exist_ok=True)
        from torch.utils.tensorboard import SummaryWriter
        writer = SummaryWriter(log_dir=str(log_dir), flush_secs=5)
    log_accum = {}
    log_counts = {}
    all_log_accum = {}
    all_log_counts = {}
    step_rew_sum = 0.0
    step_rew_cnt = 0
    em_sums, em_counts = {}, {}
    counters = EpisodeCounters(episode_counters)
    trackers = make_trackers(env.unwrapped, episode_trackers)
    obs, _ = env.reset()
    try:
        with torch.inference_mode():
            for step in range(1, steps + 1):
                pre_pos, pre_goal = recorder.before_step(step) if recorder is not None else (None, None)
                obs, rew, dones, extras = env.step(policy(obs))
                returns += rew
                lengths += 1
                step_rew_sum += float(rew.mean())
                step_rew_cnt += 1
                done = dones.bool()
                time_outs = extras.get("time_outs")
                timed_out = (time_outs.bool() & done) if time_outs is not None else torch.zeros_like(done)
                env_log = extras.get("log") if isinstance(extras, dict) else None
                if isinstance(env_log, dict):
                    for k, v in env_log.items():
                        if isinstance(v, (int, float)) or (isinstance(v, torch.Tensor) and v.numel() == 1):
                            fv = float(v)
                            log_accum[k] = log_accum.get(k, 0.0) + fv
                            log_counts[k] = log_counts.get(k, 0) + 1
                            all_log_accum[k] = all_log_accum.get(k, 0.0) + fv
                            all_log_counts[k] = all_log_counts.get(k, 0) + 1
                accumulate_episode_metrics(env_log, int(done.sum()), em_sums, em_counts)
                counters.record(env.unwrapped, done)
                for tracker in trackers:
                    tracker.step(done)
                if recorder is not None:
                    n = recorder._n
                    recorder.after_step(
                        pre_pos,
                        pre_goal,
                        returns[:n].detach().cpu().tolist(),
                        done[:n].detach().cpu().tolist(),
                        timed_out[:n].detach().cpu().tolist(),
                    )
                if clip_recorder is not None:
                    clip_recorder.on_step(step, bool(done[0]))
                if done.any():
                    if hasattr(policy, "reset"):
                        policy.reset(done)
                    timeouts += int(timed_out.sum())
                    falls += int((done & ~timed_out).sum())
                    done_returns += returns[done].tolist()
                    done_lengths += lengths[done].tolist()
                    returns[done] = 0
                    lengths[done] = 0
                if writer is not None and (step % 24 == 0 or step == steps):
                    elapsed = max(time.time() - start, 1e-6)
                    writer.add_scalar("Eval/running_return", float(returns.mean()), step)
                    writer.add_scalar("Eval/step_reward", step_rew_sum / max(step_rew_cnt, 1), step)
                    writer.add_scalar("Perf/steps_per_second", (step * num_envs) / elapsed, step)
                    step_rew_sum = 0.0
                    step_rew_cnt = 0
                    if done_returns:
                        stats = summarize(done_returns, done_lengths, falls, timeouts, num_envs)
                        writer.add_scalar("Eval/mean_return", stats["mean_return"], step)
                        writer.add_scalar("Eval/mean_episode_length", stats["mean_episode_length"], step)
                        writer.add_scalar("Eval/fall_rate", stats["fall_rate"], step)
                        writer.add_scalar("Eval/mean_reward_per_step", stats["mean_reward_per_step"], step)
                        writer.add_scalar("Eval/episodes", stats["episodes"], step)
                    for k, tot in log_accum.items():
                        writer.add_scalar(k, tot / log_counts[k], step)
                    log_accum.clear()
                    log_counts.clear()
                    writer.flush()
                now_t = time.time()
                if on_progress is not None and (step == steps or now_t - last_emit >= progress_interval_s):
                    last_emit = now_t
                    on_progress({
                        "phase": "extra_metrics" if (step == steps and extra_metrics is not None) else "rollout",
                        "step": step,
                        "steps": steps,
                        "percent_complete": round(rollout_pct_cap * step / steps, 1),
                        "results": _rollout_payload(
                            task_id, checkpoint, num_envs, steps, episode_steps, fallen_probability,
                            settings, dt, done_returns, done_lengths, falls, timeouts, start,
                            {**episode_metric_means(em_sums, em_counts), **counters.summary(),
                             **tracker_summary(trackers)}),
                    })
    finally:
        if clip_recorder is not None:
            clip_recorder.close()
        if writer is not None:
            writer.flush()
            writer.close()
    if all_log_accum:
        print("-" * 80, flush=True)
        for k in sorted(all_log_accum):
            print(f"{k:>38}: {all_log_accum[k] / all_log_counts[k]:.4f}", flush=True)
        print("-" * 80, flush=True)
    extra = extra_metrics(env_cfg, runner, device) if extra_metrics else {}
    env.close()
    if recorder is not None:
        with open(traces_out, "w", encoding="utf-8") as tf:
            json.dump(recorder.traces, tf)

    return {
        **_rollout_payload(
            task_id, checkpoint, num_envs, steps, episode_steps, fallen_probability,
            settings, dt, done_returns, done_lengths, falls, timeouts, start,
            {**episode_metric_means(em_sums, em_counts), **counters.summary(),
             **tracker_summary(trackers)}),
        **extra,
    }


def main(register_modules=(), extra_metrics=None, episode_counters=None, episode_trackers=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task_id")
    parser.add_argument("--checkpoint", required=True)
    parser.add_argument("--num-envs", type=int, default=512)
    parser.add_argument("--steps", type=int, default=1000,
                        help="minimum rollout steps; raised to one full episode + 1")
    parser.add_argument("--fallen-probability", type=float, default=None,
                        help="share of episodes that start knocked over (default: the task's)")
    parser.add_argument("--out", required=True)
    parser.add_argument("--traces-out", default=None,
                        help="optional JSON path for episode/gate trajectory traces")
    parser.add_argument("--video-dir", default=None,
                        help="optional directory for periodic clip_<step>.mp4/.gif recordings")
    parser.add_argument("--clip-interval", type=int, default=500,
                        help="steps between periodic eval clips (default 500)")
    parser.add_argument("--clip-seconds", type=float, default=5.0,
                        help="max seconds per periodic eval clip (default 5.0)")
    parser.add_argument("--stop-on-done", action="store_true",
                        help="end each eval clip early on env-0 crash/termination")
    parser.add_argument("--camera-distance", type=float, default=None)
    parser.add_argument("--camera-elevation", type=float, default=None)
    parser.add_argument("--clip-width", type=int, default=640)
    parser.add_argument("--clip-height", type=int, default=480)
    parser.add_argument("--log-dir", default=None,
                        help="optional directory for TensorBoard eval metric events")
    parser.add_argument("--device", default="cuda:0" if torch.cuda.is_available() else "cpu")
    parser.add_argument("--register", nargs="*", default=list(register_modules))
    args = parser.parse_args()

    camera = None
    if args.camera_distance is not None and args.camera_elevation is not None:
        camera = {"distance": args.camera_distance, "elevation": args.camera_elevation}

    def _emit_progress(payload):
        print(f"{EVAL_PROGRESS_PREFIX}{json.dumps(payload)}", flush=True)

    result = evaluate(args.task_id, args.checkpoint, args.num_envs, args.steps, args.device,
                      register_modules=args.register, fallen_probability=args.fallen_probability,
                      extra_metrics=extra_metrics, on_progress=_emit_progress,
                      traces_out=args.traces_out, video_dir=args.video_dir,
                      clip_interval=args.clip_interval, clip_seconds=args.clip_seconds,
                      stop_on_done=args.stop_on_done, camera=camera,
                      clip_size=(args.clip_width, args.clip_height),
                      log_dir=args.log_dir, episode_counters=episode_counters,
                      episode_trackers=episode_trackers)
    with open(args.out, "w") as f:
        json.dump(result, f, indent=2)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
