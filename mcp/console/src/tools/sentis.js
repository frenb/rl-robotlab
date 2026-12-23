// Clone a Unity gym scene, strip its ROS node, and drop an mjlab ONNX
// policy in for Sentis. This picks the model; Unity.exe runs on the Windows
// desktop as the runner's sentis.deploy task (scripts/runner/tasks/sentis.mjs).
// Procedure: skills/deploy-sentis-gym/SKILL.md. Contract: docs/jetracer-onnx-contract.md.

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { list } from '../api.js';
import { REPO_ROOT } from '../docker.js';
import { hostTask, requireRunner } from '../runner.js';
import { confirmArg, currentRobotMeta, defineTool, requireConfirm, resolveRow } from '../util.js';

// In the agent container the saved_models folder is mounted here instead of beside the repo.
const SAVED_MODELS = fs.existsSync('/saved_models') ? '/saved_models' : path.join(REPO_ROOT, '..', 'saved_models');
const SOURCE_SCENE = 'Assets/Scenes/real2sim-home-track-mujoco.unity';
const DEST_SCENE = 'Assets/Scenes/real2sim-home-track-mujoco-sentis.unity';
const HOME_TASK = 'Mjlab-Real2SimFences-Flat-JetRacer';

const WCOURSE_TASK = 'Mjlab-WCourse-Flat-JetRacer';
const SCENE_TASK = {
  'real2sim-home-track-mujoco': HOME_TASK,
  'w-course-jetracer': WCOURSE_TASK,
  'w-course': WCOURSE_TASK,
};

function taskForScene(sceneName) {
  if (SCENE_TASK[sceneName]) return SCENE_TASK[sceneName];
  if (/w-course/i.test(sceneName)) return WCOURSE_TASK;
  return HOME_TASK;
}

function mediaRoots() {
  const roots = Object.values(currentRobotMeta())
    .filter((r) => r.media_prefix && r.saved_models_subdir && r.media_prefix !== '/saved_models/')
    .map((r) => [r.media_prefix, path.join(SAVED_MODELS, r.saved_models_subdir)]);
  return [...roots, ['/saved_models/', SAVED_MODELS]];
}

function hostPath(stored) {
  if (!stored || typeof stored !== 'string') return null;
  if (path.isAbsolute(stored) && fs.existsSync(stored)) return stored;
  const root = mediaRoots().find(([prefix]) => stored.startsWith(prefix));
  if (!root) return null;
  return path.join(root[1], ...stored.slice(root[0].length).split('/').filter(Boolean));
}

async function pickModel(modelId, sceneName) {
  const models = await list('/get_models');
  if (modelId) return resolveRow(models, modelId, 'model');
  const task = taskForScene(sceneName);
  const candidates = models
    .filter((m) => m.task_id === task && m.onnx_location && (m.obs_dim == null || m.obs_dim === 31) && (m.act_dim == null || m.act_dim === 2))
    .sort((a, b) => String(b.updated_at || b.create_date || '').localeCompare(String(a.updated_at || a.create_date || '')));
  const onDisk = candidates.find((m) => {
    const p = hostPath(m.onnx_location);
    return p && fs.existsSync(p);
  });
  if (!onDisk) {
    throw new Error(`No ${task} model with a 31x2 onnx_location on this host. Pass model or onnx_path.`);
  }
  return onDisk;
}

function minWheelVel(taskId) {
  return /WCourse/i.test(String(taskId || '')) ? 6 : -10;
}

export async function deploySentisScene({ confirm, model, onnx_path, scene, overwrite = false, timeout_minutes = 15 }) {
  requireConfirm(confirm, 'Cloning a Sentis scene and replacing StreamingAssets/policy.onnx');
  const sceneName = (scene || 'real2sim-home-track-mujoco').replace(/\.unity$/i, '').replace(/^.*[\\/]/, '');
  if (!/^[A-Za-z0-9._-]+$/.test(sceneName)) throw new Error(`unsafe scene name ${JSON.stringify(sceneName)}`);
  await requireRunner('sentis');

  let chosen = null;
  let onnxRel = null;
  if (!onnx_path) {
    chosen = await pickModel(model, sceneName);
    if (chosen.obs_dim != null && chosen.obs_dim !== 31) throw new Error(`model ${chosen._id} obs_dim is ${chosen.obs_dim}, expected 31`);
    if (chosen.act_dim != null && chosen.act_dim !== 2) throw new Error(`model ${chosen._id} act_dim is ${chosen.act_dim}, expected 2`);
    const file = hostPath(chosen.onnx_location);
    if (!file || !fs.existsSync(file)) {
      throw new Error(`onnx_location ${chosen.onnx_location} is not a file under saved_models (${file || 'unmapped'}).`);
    }
    onnxRel = path.relative(SAVED_MODELS, file).split(path.sep).join('/');
    if (onnxRel.startsWith('..') || path.isAbsolute(onnxRel)) {
      throw new Error(`onnx_location ${chosen.onnx_location} is outside saved_models; pass onnx_path instead.`);
    }
  }

  const taskId = chosen?.task_id || taskForScene(sceneName) || '';
  const minVel = minWheelVel(taskId);
  const note = [
    chosen ? `model ${chosen._id}` : `file ${path.basename(String(onnx_path).replace(/\\/g, '/'))}`,
    taskId && `task ${taskId}`,
    `minReverseWheelVel ${minVel}`,
  ].filter(Boolean).join('; ');

  const out = await hostTask('sentis.deploy', {
    onnx_rel: onnxRel,
    onnx_path: onnx_path || null,
    scene: sceneName,
    min_wheel_vel: minVel,
    note,
    overwrite,
    timeout_minutes,
  }, { timeoutS: (timeout_minutes + 5) * 60 });
  const steps = [
    chosen ? `model ${chosen._id} task ${chosen.task_id || ''} onnx ${chosen.onnx_location}` : `onnx_path ${onnx_path}`,
    ...(out.steps || []),
  ];
  return {
    ...out,
    steps,
    model: chosen ? { id: String(chosen._id), task_id: chosen.task_id || null, onnx_location: chosen.onnx_location } : null,
    note: 'Play the -sentis scene in the editor. A player uses policy.sentis. The source scene still has RosNode. This does not build a gym exe.',
  };
}

export function register(server) {
  defineTool(server, 'deploy_sentis_scene', {
    title: 'Clone a gym scene onto Sentis',
    description: 'Runs Unity on the Windows machine through the lab runner. Clones a Unity scene (default real2sim-home-track-mujoco), deletes its RosNode / SimController, '
      + 'adds SentisCarDriver, and copies an mjlab ONNX (31 inputs, 2 outputs) to unity6.6/Assets/StreamingAssets/policy.onnx '
      + 'plus policy.sentis for a player. Binds the graph in the editor. Does not start training and does not edit the source scene. '
      + 'Follow skills/deploy-sentis-gym/SKILL.md. The destination scene name must end with -sentis so play mode does not open ROS. '
      + 'Requires confirm: true. Close the Unity editor on unity6.6 first.',
    destructive: true,
    input: {
      confirm: confirmArg,
      model: z.string().optional().describe('Model id (full or the last 8+ characters). Default: newest on-disk 31x2 export for the scene task.'),
      onnx_path: z.string().optional().describe('Path to an .onnx file on the Windows machine (where Unity runs). Overrides model.'),
      scene: z.string().optional().describe('Source scene file name under Assets/Scenes, without .unity. Default real2sim-home-track-mujoco.'),
      overwrite: z.boolean().optional().describe('Replace the destination scene and StreamingAssets policy if they exist. Default false.'),
      timeout_minutes: z.number().int().min(2).max(40).optional().describe('Editor batch time. Default 15.'),
    },
  }, (args) => deploySentisScene(args));
}

export const __test = { hostPath, minWheelVel, SOURCE_SCENE, DEST_SCENE };
