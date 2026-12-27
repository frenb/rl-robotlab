#!/usr/bin/env node
// MCP server for the rl-robotlab console: everything the dashboard tabs do,
// over the dashboard's HTTP API, plus publishing gym builds to GitHub releases.
//
// Transports:
//   stdio (default) — Cursor / Claude Desktop spawn this process
//   --http          — Streamable HTTP at /mcp (local now, GKE Ingress later)

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BASE_URL } from './api.js';
import { listenHttp } from './http.js';
import * as jobs from './tools/jobs.js';
import * as models from './tools/models.js';
import * as designs from './tools/designs.js';
import * as gymsDemos from './tools/gymsDemos.js';
import * as madscientist from './tools/madscientist.js';
import * as releases from './tools/releases.js';
import * as weakness from './tools/weakness.js';
import * as unity from './tools/unity.js';
import * as curricula from './tools/curricula.js';
import * as media from './tools/media.js';
import * as experiments from './tools/experiments.js';
import * as robots from './tools/robots.js';
import * as tasks from './tools/tasks.js';
import * as services from './tools/services.js';
import * as dashboard from './tools/dashboard.js';
import * as sentis from './tools/sentis.js';
import * as auth from './tools/auth.js';
import * as find from './tools/find.js';

export function createServer() {
  const server = new McpServer(
    { name: 'roboracer-console', version: '0.1.0' },
    {
      instructions: `Operates the rl-robotlab training console at ${BASE_URL}: job queue, models, leaderboard and analysis, `
        + 'reward and experiment designs, gyms, demos, the SMART-E research agent, gym GitHub releases, and the '
        + 'Unity car clients on this host. Two robots share the queue: roboracer (car, Unity + SAC; the default) and '
        + 'microduck (mjlab + PPO, run by the duck worker). Jobs, models, gyms, reward and experiment designs and logs take '
        + 'a robot argument; the weakness map, demos, releases and Unity tools are roboracer only. '
        + 'Ids may be given in full or as the last 8 characters the dashboard shows; designs and gyms also by name. '
        + 'Curricula chain training stages as jobs (one TRAIN job per stage, gated by an EVAL job); see '
        + 'get_curriculum_capabilities for which robots support them. '
        + 'Experiments (create_experiment) compare a control with arms over several seeds at idle priority and '
        + 'propose, apply or reject the change on a confidence interval. '
        + 'Importing a new robot follows skills/import-robot/SKILL.md: scaffold_robot, check_robot, start_robot_smoke. '
        + 'When a stack service is stale or stuck, check it with list_services and tail_service_log and restart it with '
        + 'restart_services rather than asking the user to run docker commands. '
        + 'Car trainer unit tests (rl_agent/test_*.py) run with run_car_tests inside sim-controller; mjlab robot plugin '
        + 'tests use run_robot_tests. '
        + 'Unity / MuJoCo gym clients: set_unity_clients for count, set_unity_headless to flip -batchmode (no windows) '
        + 'on or off without restarting the stack; supervisors pick it up on their next gym poll (~10 s). '
        + 'Patched Unity players: rebuild_gym_inplace builds unity/unity6.6 and robocopy /MIR over the existing gym folder '
        + '(pause the car job first) so the same gym_file_path picks up the fix. '
        + 'In-player mjlab policies: deploy_sentis_scene clones a gym scene, strips RosNode, and binds a 31x2 ONNX with Sentis '
        + '(skills/deploy-sentis-gym/SKILL.md). It does not replace ros-server for the existing lockstep gyms. '
        + 'Creating training jobs: pass only the settings the user gave. create_job answers needs_decision when the expert '
        + 'demos, iterations, reward design or experiment design are open or ambiguous; ask the user those questions, '
        + 'options with the recommended one first, and call again with their answers. Don\'t fill them in yourself.',
    },
  );
  for (const group of [jobs, weakness, models, designs, gymsDemos, madscientist, releases, unity, curricula, media, experiments, robots, tasks, services, dashboard, sentis, auth, find]) {
    group.register(server);
  }
  return server;
}

function wantsHttp(argv = process.argv.slice(2)) {
  if (argv.includes('--http') || argv.includes('--transport=http')) return true;
  if (argv.includes('--stdio') || argv.includes('--transport=stdio')) return false;
  return String(process.env.MCP_TRANSPORT || '').toLowerCase() === 'http';
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (wantsHttp()) {
    await listenHttp(createServer);
  } else {
    await createServer().connect(new StdioServerTransport());
  }
}
