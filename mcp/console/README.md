# roboracer-console MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets a coding agent do anything the web console can: queue and manage jobs, evaluate and compare models, edit reward and experiment designs, read the weakness map, and publish gym builds. It talks to the dashboard's HTTP API, so it applies the same rules the console UI does (job state transitions, demo requirements per course, model eval rules), and destructive tools require `confirm: true`.

## Setup

Requires Node 22+ and a running stack (dashboard on http://localhost).

```bash
cd mcp/console && npm install
```

## Transports (Cursor vs standalone / GKE)

The tool surface is the same for every transport. Only how clients connect changes.

| Mode | How | Use when |
|---|---|---|
| **stdio** (default) | Cursor / Claude spawn `node src/index.js` | Local IDE chat (`.cursor/mcp.json`) |
| **Streamable HTTP** | `npm run start:http` → `http://127.0.0.1:3100/mcp` | Cursor-free local agents, MCP Inspector, later GKE |

```bash
# Local HTTP (binds 127.0.0.1:3100 by default)
cd mcp/console && npm run start:http

# Optional: auth + bind for containers / GKE
set MCP_AUTH_TOKEN=…          # require Authorization: Bearer …
set MCP_HOST=0.0.0.0
set MCP_PORT=3100
set MCP_ALLOWED_HOSTS=localhost,127.0.0.1,mcp.example.com
npm run start:http
```

Health probe for k8s: `GET /health`. MCP endpoint: `POST /mcp` (stateless Streamable HTTP — safe to scale replicas).

**Cursor over HTTP** (instead of stdio) — point the MCP config at the URL:

```json
{
  "mcpServers": {
    "roboracer-console": {
      "url": "http://127.0.0.1:3100/mcp"
    }
  }
}
```

**GKE later:** same Node process in a Deployment + Service/Ingress on `/mcp`, set `MCP_HOST=0.0.0.0`, require `MCP_AUTH_TOKEN` (or mesh/OIDC in front). Keep Windows-only tools (`set_unity_*`, `list_gym_builds`, `package_gym`, host `docker compose`) on a host agent or return clear errors from a cloud replica — they need the GPU/Unity machine, not the cluster control plane.

`ROBORACER_DASHBOARD_URL` if the dashboard is not on http://localhost. Publishing gyms needs the GitHub CLI (`gh`) signed in.

## Tools

| Area | Tools |
|---|---|
| Jobs | `list_jobs`, `get_job`, `create_job`, `update_jobs`, `delete_jobs`, `get_queue_state`, `set_queue_paused`, `tail_trainer_log` |
| Weakness | `get_weakness_map`, `get_weakness_at`, `get_difficult_sections`, `suggest_start_gates` |
| Models | `list_models`, `get_model`, `get_model_reward_source`, `delete_model`, `promote_model`, `eval_models`, `compare_models`, `compare_link`, `get_leaderboard`, `get_env_specs` |
| Designs | `list_reward_designs`, `get_reward_design`, `lint_reward_design`, `create_reward_design`, `update_reward_design`, `set_reward_design_archived`, `list_reward_specs`, `write_task_reward_spec`, `get_task_reward_spec_write`, `get_experiment_design_schema`, `list_experiment_designs`, `get_experiment_design`, `create_experiment_design`, `update_experiment_design`, `set_experiment_design_archived` |
| Gyms and demos | `list_gyms`, `create_gym`, `update_gym`, `set_gym_archived`, `list_demos`, `create_demo`, `update_demo`, `set_demo_archived` |
| SMART-E | `list_proposals`, `get_proposal`, `get_madscientist_activity`, `decide_proposal`, `edit_proposal` |
| Releases / gym builds | `list_releases`, `list_gym_builds`, `package_gym`, `rebuild_gym_inplace`, `add_gym_to_release`, `delete_release_asset` |
| Unity clients | `get_unity_clients`, `set_unity_clients`, `set_unity_headless` |
| Media | `review_media` |

`set_unity_headless` flips Unity / MuJoCo gym clients between windowed and `-batchmode` via `/set_desired_gym` (supervisors relaunch within ~10 s). `set_unity_clients` changes count + trainer `--num-envs`. `rebuild_gym_inplace` builds `unity`/`unity6.6` and mirrors over an existing gym folder so a paused job keeps the same `gym_file_path`.

`review_media` returns frames from a run's progress clips (MP4 or GIF), or from any media URL or local file, as images. It needs `ffmpeg` and `ffprobe` on `PATH`, or `FFMPEG_PATH` and `FFPROBE_PATH` set.

`get_difficult_sections` and `suggest_start_gates` need the dashboard's `/weakness_by_gate` endpoint, added alongside them.

## Test

```bash
node test/smoke.js
```

Runs every read tool and the create/update/archive paths against the live stack. What it creates is named `mcp-smoke-*`: test jobs are created as DONE (so the trainer never runs them) and deleted; designs, gyms and demos are archived.
