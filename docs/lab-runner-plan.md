# SMART-E in Compose, Windows work through a runner

Status: steps 1 and 2 are done (Dec 17); steps 3 and 4 are proposed.

## Why

The SMART-E chat bridge (`agent/`, port 8790) and the console tool server it starts
(`mcp/console`) run as plain Node processes on the Windows host, started by
`scripts/Start-Agent.ps1` under a PowerShell supervisor. Nothing starts them after a
reboot, so after the Windows Update restart on Dec 17 the dashboard chat showed
"failed to fetch" until someone ran `Start-Agent.ps1` again.

Two constraints shape the fix:

1. **Easy to install, and deployable to GKE later** (see
   [gke-multiuser-platform-plan.md](gke-multiuser-platform-plan.md)). The lab core has
   to be ordinary Linux containers that Compose (and later Kubernetes) keeps running.
2. **Some tools need Windows.** The Unity car clients, Unity Editor builds, Sentis
   deploys, the Blender MCP add-on and the PowerShell scripts in `scripts/` run only on
   a Windows desktop with a GPU and a logged-in session.

A container can't run those Windows tools, and a GKE pod can't reach a desktop behind
NAT. Those tools therefore move to a **runner**: a small worker on the Windows machine
that connects out to the lab, claims Windows tasks, runs them and posts the results
back. `scripts/RunClientWrapper.ps1` already works this way: it polls
`/api/v1/runs/<job>/gym` on the dashboard to decide which gym to launch.

```
 Compose today / GKE later                         Windows desktop (optional)
 +--------------------------------------------+     +----------------------------+
 | dashboard (API + web app)  <---------------+-----+ lab runner                 |
 |   /api/v1/runners/*  (task queue in Mongo) |  out|  capabilities: unity,      |
 | agent (SMART-E bridge, port 8790)          | HTTPS  gym_build, sentis,       |
 |   +- console tool server (stdio child)     |     |  blender, release          |
 | mongo, trainers, curriculum, experiments   |     |  runs scripts/*.ps1, Unity |
 +--------------------------------------------+     +----------------------------+
```

## Where each tool runs

| Tool group | Today | After |
| --- | --- | --- |
| Jobs, models, designs, gyms, curricula, experiments, leaderboard (dashboard API) | host bridge | `agent` container |
| `edit_file`, `run_command`, git, pull requests | host (PowerShell) | `agent` container (sh, repo bind-mounted) |
| `list_services`, `tail_service_log`, `restart_services`, `start_robot_worker`, `set_lab_auth`, robot/task checks (`docker`) | host Docker CLI | `agent` container through the Docker socket (Compose only; Kubernetes API on GKE) |
| `build_dashboard` | host npm | `agent` container (needs Linux build binaries, see step 1 gaps) |
| `get_unity_clients`, `set_unity_clients` | host PowerShell | runner tasks `unity.list`, `unity.set_clients` (done) |
| `set_unity_headless` | dashboard `/set_desired_gym` | unchanged: the client supervisors already poll the dashboard |
| `list_gym_builds`, `package_gym`, `rebuild_gym_inplace` | host Unity + robocopy | runner tasks `gym.*` (done) |
| `list_releases`, `add_gym_to_release`, `delete_release_asset` | host `gh` | runner tasks `release.*` (done) |
| `deploy_sentis_scene` | host Unity Editor | runner task `sentis.deploy` (done) |
| Blender MCP (`agent/mcp.json`) | `uvx.exe` on host | runner relay, `mcp.relay` (done) |

## Runner protocol

The dashboard API hosts the queue. It is already reachable from every client and every
container, it already has auth, and on GKE it sits behind the ingress. Tasks are
documents in a Mongo `runner_tasks` collection; runners are documents in `runners`.

All runner calls send `Authorization: Bearer <token>`, and the token alone identifies
the runner. `POST /api/v1/runners/tokens {runner_id}` mints a token
(`Install-Runner.ps1` calls it). The token is returned once and only its SHA-256 is
stored. `DELETE /api/v1/runners/<id>` revokes it. Those two calls, and queueing or
cancelling tasks, are God-only when sign-in is on. The three runner calls below skip
sign-in (`auth.ts` `isRunnerPath`) and check the token instead. Runners never accept
inbound connections. The code is in `dashboard/src/api/runners.ts`.

**Heartbeat.** Sent on start, then every 15 s:

```
POST /api/v1/runners/heartbeat
{ "version": "1", "os": "win32 10.0.26300", "capabilities": ["unity"],
  "busy": ["<task_id>", ...], "info": { "host": "CALDORF", "node": "v22..." } }
-> { "ok": true, "cancel": ["<task_id>"] }
```

A runner with no heartbeat for 45 s is offline. The heartbeat's `busy` list renews the
60 s lease of each task the runner is running. A task whose lease runs out goes back to
`queued` if its kind has `retry` (once; two attempts in all), and otherwise becomes
`failed` with `runner lost`.

**Claim.** A long poll that holds for up to 25 s (it checks Mongo every second):

```
POST /api/v1/runners/claim        { "capabilities": [...] }
-> 200 { "task": { "id", "kind", "input", "timeout_s" } }  |  204
```

Claiming sets `status: running`, `runner_id` and `lease_until` in one atomic
`findOneAndUpdate`, so two runners can't take the same task. The runner runs up to
eight tasks at once, so a quick `unity.list` doesn't wait behind a long
`unity.set_clients` or an open relay session.

**Progress.** Not built yet. Heartbeats keep long tasks alive, and the result carries
the script's last lines.

**Finish.**

```
POST /api/v1/runners/tasks/<id>/result     { "ok": true, "output": {...} }
                                         | { "ok": false, "error": "...", "output": {...} }
```

A second result, or one from another runner, gets a 409. The runner gives up on a 409,
because the lab has already moved on.

**Console side.** `hostTask(kind, input, { timeoutS })` in `mcp/console/src/runner.js`
posts to `POST /api/v1/runner-tasks`, which uses the lab's own auth, not a runner token.
It then waits on `GET /api/v1/runner-tasks/<id>?wait=25` until the task finishes, and
cancels it (`POST /api/v1/runner-tasks/<id>/cancel`) if it overruns. If no online
runner has the capability, the POST fails at once (409) and tells the user how to start
the runner, so the chat never waits on nothing. A queued task nobody claims within 60 s
fails too. Tools that change things call `requireRunner(capability)` first, so
`set_unity_clients` refuses before it stops the trainer. When the console runs on
Windows itself (the host bridge), `hostTask` runs the same function from
`scripts/runner/tasks.mjs` in place.

**Delivery.** At most once per claim. A task kind that is safe to repeat says so with
`retry: true`, and only those tasks go back to the queue when a runner is lost. Output is
capped at 256 KB; larger artifacts (gym zips, logs) stay on the runner's disk or go to
the release asset store, and the result carries only their paths.

**MCP relay.** Blender MCP is a stream, not a one-shot task. An `agent/mcp.json` entry
with `"viaRunner": true` runs as usual on Windows. Elsewhere (the container) the bridge
starts `scripts/runner/relay-stdio.mjs <name>` in its place, which opens a WebSocket to
`/api/v1/relay/<name>` (lab auth, God only). The dashboard (`api/relay.ts`) queues an
`mcp.relay` task for a runner with the `mcp:<name>` capability. The runner starts the
server from its own `agent/mcp.json` and dials back in on
`/api/v1/runners/relay/<session>` with its token, and the dashboard joins the two
sockets, one JSON-RPC message per text frame. Either side closing ends the session and
the task; the bridge starts a new session on its next call. The relay task holds one of
the runner's eight slots while the session is open.

## Task list

| Kind | Capability | Input | Output | Retry | Replaces |
| --- | --- | --- | --- | --- | --- |
| `unity.list` (done) | `unity` | none | `Get-Process` rows of the clients | yes | `get_unity_clients` |
| `unity.set_clients` (done) | `unity` | `count` 0-4, `stagger_seconds` | script output tail | no | `set_unity_clients` (`Start-Clients.ps1` / `Stop-Clients.ps1`) |
| `gym.list_builds` | `gym_build` | none | builds in UnityBinary and unity/Builds | yes | `list_gym_builds` |
| `gym.package` | `gym_build` | `build`, `overwrite` | zip path, sha256 | yes | `package_gym` |
| `gym.rebuild` | `gym_build` | `name`, `replace`, `gym` (looked up by the console), `unity_project`, ... | steps, build and mirror log tails | no | `rebuild_gym_inplace` |
| `release.list` | `release` | `limit` | releases with assets | yes | `list_releases` |
| `release.add_gym` | `release` | `build`, `tag`, `create_release`, `replace`, ... | URLs, sha256, verify | no | `add_gym_to_release` |
| `release.delete_asset` | `release` | `tag`, `asset` | deleted name | no | `delete_release_asset` |
| `sentis.deploy` | `sentis` | `onnx_rel` (under saved_models) or `onnx_path`, `scene`, `min_wheel_vel`, ... | new scene path, editor log | no | `deploy_sentis_scene` |
| `mcp.relay` | `mcp:<name>` | `server`, `session` (queued by `api/relay.ts`) | message count | no | `agent/mcp.json` `viaRunner` servers |

The code is in `scripts/runner/tasks/` (`unity.mjs`, `gyms.mjs`, `sentis.mjs`,
`mcp.mjs`). The console keeps what needs the lab rather than the desktop: dashboard
lookups (models, gyms, jobs), the car-job check before a rebuild, confirmations, and
registering a gym after an upload. The runner has no task that runs arbitrary PowerShell.
Each kind runs fixed code with validated arguments, and `mcp.relay` starts only servers
named in the runner's own `agent/mcp.json`, so a stolen lab token can't run arbitrary
commands on the desktop.

## Steps

**Step 1: SMART-E bridge in Compose (done).**
- An `agent` service in `docker-compose.yml`, built from `docker/agent/Dockerfile`
  (Node 22, Docker CLI with Compose, git, gh, ffmpeg), with `restart: unless-stopped`.
  It is published on `127.0.0.1:8790` only, as before. It is in the base file, not an
  overlay, so `Start-Stack`'s `up --remove-orphans` doesn't delete it.
- The code, the entrypoint and the chats (`agent/.sessions`) come from the repo,
  bind-mounted read-write at `/lab`, so a container restart picks up edits.
  `../saved_models` is mounted read-only at `/saved_models` for media paths.
- The host's `node_modules` hold Windows binaries (`@cursor/sdk-win32-x64`, rolldown,
  lightningcss, oxide, TypeScript 7). Empty tmpfs mounts hide them under `agent/` and
  `mcp/console/`, so Node falls through to the image's `/node_modules`. The image also
  installs the Linux builds of the dashboard app's native packages, at the versions in
  its lockfile, so `build_dashboard` works. Rebuild the image
  (`docker compose build agent`) after changing those dependencies.
- The Docker socket is mounted for the Compose tools. Docker Desktop reports the repo
  mount as `C:\Users\...`, which the entrypoint translates to the path its VM uses,
  `/run/desktop/mnt/host/c/Users/...`. It links the repo there, and the console runs
  `docker compose` from that path (`LAB_COMPOSE_DIR`). Compose then resolves every bind
  source to the folders the existing containers use. The config hashes still differ
  from the host's (`C:\` against `/run/...`), so every `up` from chat passes
  `--no-deps`; otherwise it would recreate dependencies such as mongo. `restart_services`
  also refuses to restart `agent`, since that would cut the reply off.
- Git in the container uses `core.checkStat minimal`. Without it, every `git status`
  re-hashed the whole checkout (minutes) after the host's Git had touched the index;
  with it, a status takes about 10 s, against 0.2 s on the host.
- `list_jobs` scanned `robots/*/robot.yaml` once per media path per job. That was fast on
  NTFS, but took more than 3 minutes through the bind mount. It now scans once per call
  (275 ms).
- `AGENT_HOST` (default `127.0.0.1`) lets the container listen on `0.0.0.0`.
  `ROBORACER_DASHBOARD_URL=http://dashboard`.
- `Start-Stack.ps1` and `Start-Agent.ps1` now start the `agent` service, after stopping
  any host bridge. `Stop-Agent.ps1` now kills only `node` listeners, since Docker
  Desktop holds the port while the container runs. `Start-Agent.ps1 -OnHost` (and
  `Start-Stack.ps1 -AgentOnHost`) runs the old host bridge for the Windows tools until
  step 2, after `docker compose stop agent`, because both want port 8790.
- To come back after a reboot, Docker Desktop must start at sign-in: Settings, then
  General, then "Start Docker Desktop when you sign in". It can't start before anyone
  signs in, which is another reason the runner should be a logon task.
- Gaps left by step 1: the gym build, release and Sentis tools failed in the container,
  and the Blender server in `agent/mcp.json` showed as failed in `/status` (steps 2 and
  3 closed these through the runner). Git pushes and `gh` from `run_command` still need
  `GH_TOKEN` in `.env`, because the Windows credential manager isn't reachable from the
  container.

**Step 2: runner MVP (done).**
- The dashboard has the queue (`api/runners.ts`, the `runners` and `runner_tasks`
  collections) and the auth rules above.
- The runner is `scripts/runner/runner.mjs`, a Node script with no dependencies.
  `scripts/runner/tasks.mjs` holds the task kinds, and the console reuses it on Windows.
  The config, with the dashboard URL, the runner id and the token, is in
  `scripts/runner/.runner.json` (gitignored). The runner logs to `tmpdata/runner.log`.
- `scripts\Install-Runner.ps1` gets a token, writes the config and registers the
  "Lab Runner" scheduled task (at sign-in, as you, interactive, so Unity opens on your
  desktop). Then it starts the runner and waits until the dashboard shows it online. It
  needs no admin rights. `Start-Runner.ps1` and `Stop-Runner.ps1` start and stop it.
- The task runs `conhost.exe --headless` around a PowerShell loop that relaunches
  `node` 5 s after it exits. There were two reasons:
  - Task Scheduler's restart-on-failure doesn't fire when the process exits, only when
    the task fails to launch.
  - Without its own `conhost`, Windows 11 hosted the runner's hidden console in the
    same Windows Terminal process as the Unity supervisor tabs. `Stop-Clients.ps1`
    closes that process, which killed the runner mid-task.
- Verified from the `agent` container:
  - `set_unity_clients` started a client and a matching trainer (about 30 s), and
    `set_unity_clients` with count 0 stopped them.
  - With no runner, `get_unity_clients` still answers, with a note, and
    `set_unity_clients` refuses before changing anything.
  - The client kept running through a runner stop and start, and a killed runner came
    back within about 8 s.
  - Against the live dashboard, a fake runner confirmed that a lost retry task is
    requeued once and then fails, that a cancel reaches the runner through its
    heartbeat, that an unclaimed task fails after 60 s, and that bad, revoked or
    duplicate calls are refused.

**Step 3: remaining Windows tools (done).**
- The gym build, release and Sentis tools are runner tasks (table above). The console no
  longer runs PowerShell at all (`docker.js` lost `powershell()`). On Windows (the host
  bridge) `hostTask` still runs the same task code in place, so no `LAB_HOST_MODE` flag
  was needed.
- The runner has a `package.json` for `yazl` (zipping gyms), which `Install-Runner.ps1`
  installs with `npm ci`; the console dropped it. The runner imports `yazl` only when it
  zips, so a runner without it still does its other tasks. The runner reports
  `gym_build`, `release` (when `gh` works), `sentis` and `mcp:<name>` capabilities.
- The Blender relay is above. The dashboard's live socket moved to `noServer` mode,
  because a `ws` 7 server bound to the HTTP server answers 400 to every other upgrade
  path.
- Task timeouts can be up to 4 hours (a 3-hour Unity build plus the mirror).
- Verified from the `agent` container: `list_gym_builds` and `list_releases` (10-15 s,
  mostly `gh` and folder sizes), `package_gym` (169 files, 60 MB), and the refusal paths
  of `rebuild_gym_inplace` and `deploy_sentis_scene` (the latter after picking a model
  through `/saved_models`). The bridge in the container lists Blender's 13 tools through
  the relay; a session starts in about 8 s, the same as `uvx` on the host, plus about
  25 s the first time `uvx` fills its cache. Not run end to end, since they publish or
  overwrite things: an upload to a release, a real rebuild, a real Sentis deploy.

**Step 4: GKE.**
- Chats are in Mongo (done). `agent/src/sessions.js` keeps each chat's list entry in
  `robotaxi.agent_sessions` and the whole chat in the GridFS bucket
  `agent_session_bodies`, because image tool results take long chats past the 16 MB
  document limit. A save writes the new body, points the list entry at it, then
  deletes the old body. The bridge uses the dashboard's URL (`MONGODB_URL` in compose;
  on Windows the host bridge swaps `mongo` for `127.0.0.1`). The lab sign-in token a
  turn carries (`labToken`) is no longer stored with the chat. On first connect, the
  files in `agent/.sessions` are imported once and moved to `agent/.sessions/imported/`.
  `AGENT_SESSION_STORE=files` keeps the old one-file-per-chat store, for tests or a
  bridge with no Mongo. Verified: all 15 chats imported and match their files, and a
  20 MB chat saves in 0.6 s and loads in 0.14 s.
- The service tools gain a Kubernetes backend next to Compose.
- The bridge gets a workspace from a git clone on a PVC instead of a bind mount.
- The runner reaches the cluster through the God mode ingress with its token.

## Open questions

- Should a runner also accept TRAIN work (Unity car gyms) and replace
  `RunClientWrapper.ps1`'s own polling, or stay limited to tools? Proposed: tools only,
  for now.
- One runner per machine, or one per Unity install? Proposed: one per machine, with
  capabilities taken from what it finds installed.
