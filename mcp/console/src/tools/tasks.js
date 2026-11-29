// Writing a robot's first mjlab task (skills/author-task): fetch its model,
// scaffold a task package from the skill's templates, and check that the task
// stands, stays finite and trains before the robot is imported.

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineTool } from '../util.js';
import { REPO_ROOT, run } from '../docker.js';
import { writeScaffold } from '../robotScaffold.js';
import { assetsDir, modelFiles, taskFiles } from '../taskScaffold.js';

const robotId = z.string().regex(/^[a-z][a-z0-9_]*$/).describe('Robot id: names rl_agent/<id>/ and the task package <id>.tasks.');
const GITHUB = { 'User-Agent': 'rl-roboracer-console', Accept: 'application/vnd.github+json' };

async function github(url) {
  const res = await fetch(url, { headers: GITHUB });
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${url}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

/** A running container whose image has mjlab, preferring the robot's own and never OpenBeni's training worker. */
export async function pickTrainerContainer(robot, image = 'beni_trainer') {
  const rows = (await run('docker', ['ps', '--format', '{{.Names}}\t{{.Image}}'], { timeoutMs: 30000 }))
    .trim().split(/\r?\n/).filter(Boolean).map((l) => l.split('\t'));
  const fits = rows.filter(([name, img]) => img.includes(image) && !/beni-trainer/.test(name));
  const own = fits.find(([name]) => name.includes(`-${robot.replace(/_/g, '-')}-trainer-`));
  const pick = own || fits[0];
  if (!pick) throw new Error(`no running container from the ${image} image to run the check in (start one, e.g. start_robot_worker robot: go1)`);
  return pick[0];
}

/** Task ids a scaffolded package registers, read from its __init__.py. */
export function packageTasks(robot) {
  const file = path.join(REPO_ROOT, 'rl_agent', robot, 'tasks', '__init__.py');
  if (!fs.existsSync(file)) throw new Error(`rl_agent/${robot}/tasks/__init__.py doesn't exist; scaffold_task first`);
  return [...fs.readFileSync(file, 'utf8').matchAll(/task_id="([^"]+)"/g)].map((m) => m[1]);
}

export function register(server) {
  defineTool(server, 'fetch_robot_model', {
    title: 'Fetch a robot model from GitHub',
    description: 'Step 2 of the author-task skill (skills/author-task/SKILL.md): downloads a robot\'s MuJoCo model folder '
      + '(MJCF XML, meshes, textures) from a GitHub repository at a pinned commit into rl_agent/<id>/tasks/assets/, '
      + 'with the repository\'s license file and a SOURCE.txt recording where it came from. Find models in '
      + 'skills/import-robot/robot-index.yaml (Menagerie folders, robot_descriptions sources). Refuses to replace '
      + 'existing assets unless overwrite.',
    input: {
      id: robotId,
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).describe('owner/name, e.g. google-deepmind/mujoco_menagerie.'),
      ref: z.string().regex(/^[\w./-]+$/).describe('Commit SHA (preferred) or tag/branch.'),
      folder: z.string().describe('Folder in the repository holding the model, e.g. "unitree_go2" or "data/aliengo".'),
      license_path: z.string().optional().describe('License file in the repository; default the model folder\'s LICENSE, else the repository\'s.'),
      overwrite: z.boolean().optional(),
    },
  }, async ({ id, repo, ref, folder, license_path, overwrite }) => {
    const dest = assetsDir(id);
    if (fs.existsSync(dest) && fs.readdirSync(dest).length && !overwrite) {
      throw new Error(`rl_agent/${id}/tasks/assets already has files; pass overwrite: true to replace them`);
    }
    const tree = (await (await github(`https://api.github.com/repos/${repo}/git/trees/${ref}?recursive=1`)).json()).tree;
    const { files, total } = modelFiles(tree, folder);
    const raw = (p) => `https://raw.githubusercontent.com/${repo}/${ref}/${p}`;
    for (const f of files) {
      const out = path.join(dest, f.rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.from(await (await github(raw(f.path))).arrayBuffer()));
    }
    const candidates = license_path ? [license_path] : [`${folder.replace(/\/+$/, '')}/LICENSE`, 'LICENSE', 'LICENSE.md', 'LICENSE.txt'];
    const license = candidates.find((p) => tree.some((t) => t.path === p));
    if (!license) throw new Error(`no license file found (${candidates.join(', ')}); don't use a model without one`);
    fs.writeFileSync(path.join(dest, 'LICENSE'), Buffer.from(await (await github(raw(license))).arrayBuffer()));
    fs.writeFileSync(path.join(dest, 'SOURCE.txt'),
      `https://github.com/${repo}/tree/${ref}/${folder}\nlicense: ${license}\nfetched: ${new Date().toISOString()}\n`);
    return {
      id, assets: `rl_agent/${id}/tasks/assets`, files: files.length, megabytes: +(total / 1e6).toFixed(2), license,
      xml: files.filter((f) => /\.(xml|urdf)$/i.test(f.rel)).map((f) => f.rel),
      next: 'Read the main XML (read_file) for body, joint and foot names and joint limits, then scaffold_task with dry_run.',
    };
  });

  defineTool(server, 'scaffold_task', {
    title: 'Scaffold a robot task package',
    description: 'Step 4 of the author-task skill: writes rl_agent/<id>/tasks/, an mjlab task package, from one of '
      + 'the skill\'s templates. quadruped_velocity (mjlab\'s Go1 task) and humanoid_velocity (mjlab\'s G1 task) '
      + 'register Mjlab-Velocity-Rough-<task_name> and Mjlab-Velocity-Flat-<task_name>; arm_reach (fixed-base arm, '
      + 'end effector to sampled targets) registers Mjlab-Reach-<task_name>. The model is prepared at load time by '
      + 'mjlab_core/mjcf_prep.py (floor, motors and sensors removed; collision geoms, feet and end effector named), '
      + 'PD gains come from the armature, the standing height (or reach workspace) from the default pose. Fields '
      + 'marked [quadruped], [humanoid] or [arm] belong to that template. dry_run returns the files. Refuses to '
      + 'replace files unless overwrite. Afterwards: check_task.',
    input: {
      id: robotId,
      display_name: z.string(),
      task_name: z.string().describe('Task id suffix, e.g. "Unitree-Aliengo" -> Mjlab-Velocity-Flat-Unitree-Aliengo.'),
      template: z.enum(['quadruped_velocity', 'humanoid_velocity', 'arm_reach']).optional().describe('Default quadruped_velocity.'),
      xml: z.string().describe('Main model file inside rl_agent/<id>/tasks/assets, e.g. "xml/aliengo.xml".'),
      base_body: z.string().describe('The floating base body ("trunk", "pelvis"), or an arm\'s fixed base body.'),
      default_pose: z.record(z.string(), z.number()).describe('Joint-name regex -> angle in radians for the standing (or arm home) pose, e.g. {".*_thigh_joint": 0.8, ".*_calf_joint": -1.5}. First match wins.'),
      natural_hz: z.number().optional().describe('Joint natural frequency the PD gains are set for (stiffness = armature × (2π·hz)²); default 10, as mjlab uses. Raise it when the robot sags under zero actions and its real rotor inertia is unknown; lower it when the armature is large and the gains come out stiff.'),
      feet: z.record(z.string(), z.string()).optional().describe('[quadruped, humanoid] Foot name -> body. Quadruped: the body holding the foot\'s contact sphere, e.g. {"FR": "FR_calf", ...}. Humanoid: the foot body, all of whose collision geoms are the foot, e.g. {"left_foot": "left_ankle_roll_link", "right_foot": "right_ankle_roll_link"}.'),
      thigh_bodies: z.array(z.string()).optional().describe('[quadruped] One thigh body per foot, e.g. ["FR_thigh", ...].'),
      upper_joints: z.array(z.string()).optional().describe('[quadruped] Regexes for hip and thigh joints, e.g. [".*_hip_joint", ".*_thigh_joint"].'),
      lower_joints: z.array(z.string()).optional().describe('[quadruped] Regexes for knee joints, e.g. [".*_calf_joint"].'),
      effort_limit: z.object({ upper: z.number(), lower: z.number() }).optional().describe('[quadruped] Torque limits in N·m (URDF <limit effort>, or the MJCF motor ctrlrange).'),
      armature: z.object({ upper: z.number(), lower: z.number() }).optional().describe('[quadruped] Reflected rotor inertia in kg·m² (rotor inertia × gear ratio²); the MJCF joint armature if that is all there is.'),
      actuator_groups: z.array(z.object({
        joints: z.array(z.string()),
        effort_limit: z.number(),
        armature: z.number(),
      })).optional().describe('[humanoid, arm] One entry per motor type: joint-name regexes, torque limit in N·m (motor forcerange/ctrlrange or URDF effort) and reflected inertia in kg·m² (the joint armature). Every actuated joint must be in exactly one group.'),
      torso_body: z.string().optional().describe('[humanoid] Upper-body link kept upright and used for the camera, e.g. "torso_link".'),
      imu_site: z.string().optional().describe('[humanoid] The model\'s IMU site; default adds "imu" at the base body origin.'),
      pose_std_walking: z.record(z.string(), z.number()).optional().describe('[humanoid] Joint regex -> pose-reward tolerance in rad while walking (running gets 1.5x), as mjlab\'s G1: hip_pitch 0.3, hip_roll/yaw 0.15, knee 0.35, ankle_pitch 0.25, ankle_roll 0.1, waist 0.1-0.2, shoulders 0.15, elbow 0.15, wrist 0.3.'),
      ee_site: z.string().optional().describe('[arm] End-effector site, e.g. "attachment_site"; added to ee_body at ee_offset if the model lacks it.'),
      ee_body: z.string().optional().describe('[arm] Body to add ee_site to when the model has no such site.'),
      ee_offset: z.array(z.number()).optional().describe('[arm] Position of the added ee_site in ee_body\'s frame (m).'),
      reach_half_extent: z.array(z.number()).optional().describe('[arm] Targets are sampled within ± this (x, y, z in m, base frame) of the end effector\'s home position; default [0.15, 0.25, 0.15]. Keep it inside the arm\'s reach.'),
      overwrite: z.boolean().optional(),
      dry_run: z.boolean().optional(),
    },
  }, async ({ overwrite, dry_run, ...spec }) => {
    const { values, files } = taskFiles(spec);
    const summary = {
      tasks: values.tasks,
      register_module: values.register_module,
      task_pattern: values.task_pattern,
    };
    if (dry_run) return { dry_run: true, ...summary, files };
    return {
      ...writeScaffold(files, { overwrite }), ...summary,
      next: [`check_task robot: ${values.id}`,
        `then import-robot: scaffold_robot with register_modules ["${values.register_module}"], task_pattern "${values.task_pattern}", default_task "${values.default_task}"`],
    };
  });

  defineTool(server, 'check_task', {
    title: 'Check a robot task package',
    description: 'Step 5 of the author-task skill: runs mjlab_core/task_check.py in a running trainer container (the '
      + 'robot\'s own, else another from the same image; never OpenBeni\'s worker) against rl_agent/<id>/tasks. Per '
      + 'task: it registers; zero actions (default pose held) stay finite and the robot holds up (quadrupeds: few '
      + 'fall; humanoids: a median second before falling; arms: joints stay near the default pose); random actions '
      + 'stay finite; and with train_iterations, a short PPO run raises the mean reward. Uses the shared GPU briefly '
      + '(32 envs; train_envs for training). ok is true when all pass.',
    readOnly: true,
    input: {
      robot: robotId,
      tasks: z.array(z.string()).optional().describe('Default every task the package registers.'),
      train_iterations: z.number().int().min(0).max(300).optional().describe('Short PPO run length; 0 (default) skips it. 50 is enough to see the reward rise.'),
      train_envs: z.number().int().min(64).max(4096).optional().describe('Environments for the short run; default 1024.'),
      image: z.string().optional().describe('Trainer image to run in; default beni_trainer (mjlab 1.6).'),
    },
  }, async ({ robot, tasks, train_iterations = 0, train_envs = 1024, image }) => {
    const ids = tasks && tasks.length ? tasks : packageTasks(robot);
    const container = await pickTrainerContainer(robot, image);
    return { robot, container, ...await runTaskCheck(container, ['--register', `${robot}.tasks`, '--task', ...ids,
      '--train-iterations', String(train_iterations), '--train-envs', String(train_envs)]) };
  });
}

/** Runs mjlab_core/task_check.py in a container; its JSON result. */
export async function runTaskCheck(container, args) {
  const out = await run('docker', ['exec', '-w', '/tmp', container, 'python', '/python_ws/src/mjlab_core/task_check.py', ...args],
    { timeoutMs: 45 * 60000, okCodes: [0, 1] });
  const last = out.trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'));
  if (!last) throw new Error(`task_check printed no result:\n${out.trim().split(/\r?\n/).slice(-20).join('\n')}`);
  return JSON.parse(last);
}
