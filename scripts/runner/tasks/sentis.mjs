// Clone a Unity gym scene, strip its ROS node, and drop an mjlab ONNX policy in for
// Sentis, by running Unity.exe in batch mode against unity6.6. The console picks the
// model (mcp/console/src/tools/sentis.js); this gets its file under saved_models.
// Procedure: skills/deploy-sentis-gym/SKILL.md. Contract: docs/jetracer-onnx-contract.md.

import fs from 'node:fs';
import path from 'node:path';
import { REPO, SAVED_MODELS, powershell, psQuote, run } from '../lib.mjs';

export const PROJECT = path.join(REPO, 'unity6.6');

function unityExe() {
  if (process.env.UNITY_EDITOR && fs.existsSync(process.env.UNITY_EDITOR)) return process.env.UNITY_EDITOR;
  const versionFile = path.join(PROJECT, 'ProjectSettings', 'ProjectVersion.txt');
  const version = /^m_EditorVersion:\s*(\S+)/m.exec(fs.readFileSync(versionFile, 'utf8'))?.[1];
  if (!version) throw new Error(`no m_EditorVersion in ${versionFile}`);
  const exe = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Unity', 'Hub', 'Editor', version, 'Editor', 'Unity.exe');
  if (!fs.existsSync(exe)) throw new Error(`Unity ${version} not found at ${exe}`);
  return exe;
}

function projectLocked() {
  const lock = path.join(PROJECT, 'Temp', 'UnityLockfile');
  if (!fs.existsSync(lock)) return false;
  try {
    fs.closeSync(fs.openSync(lock, 'r+'));
    return false;
  } catch {
    return true;
  }
}

const ONNX_CHECK = [
  'import sys',
  'try:',
  '    import onnx',
  'except Exception as e:',
  '    print("NO_ONNX", e)',
  '    sys.exit(0)',
  'm = onnx.load(sys.argv[1])',
  'def dims(v):',
  '    sh = v.type.tensor_type.shape.dim',
  '    return [d.dim_value if d.dim_value else -1 for d in sh]',
  'ins = [(i.name, dims(i)) for i in m.graph.input if i.type.tensor_type.shape.dim]',
  'outs = [(o.name, dims(o)) for o in m.graph.output if o.type.tensor_type.shape.dim]',
  'print("IN", ins)',
  'print("OUT", outs)',
  'ok = any(s and s[-1] == 31 for _, s in ins) and any(s and s[-1] == 2 for _, s in outs)',
  'sys.exit(0 if ok else 3)',
].join('\n');

/** Checks the ONNX is 31 -> 2 when python has onnx; throws only when it is known to be wrong. */
async function checkOnnxShapes(file) {
  try {
    const out = (await run('python', ['-c', ONNX_CHECK, file], { timeoutMs: 60000 })).trim();
    return out.startsWith('NO_ONNX') ? { checked: false, reason: out } : { checked: true, output: out };
  } catch (e) {
    if (/exit 3\b/.test(e.message)) throw new Error(`ONNX is not 31 -> 2 (${e.message}). Refusing to copy it onto the gym.`);
    return { checked: false, reason: e.message.split('\n')[0] };
  }
}

export const TASKS = {
  /**
   * input: onnx_rel (path under saved_models) or onnx_path (a file on this machine), plus
   * scene, task_id, min_wheel_vel, note, overwrite, timeout_minutes.
   */
  'sentis.deploy': async ({
    onnx_rel, onnx_path, scene = 'real2sim-home-track-mujoco', min_wheel_vel, note, overwrite = false, timeout_minutes = 15,
  } = {}, { signal } = {}) => {
    if (!fs.existsSync(path.join(PROJECT, 'ProjectSettings', 'ProjectVersion.txt'))) throw new Error(`Unity project not found at ${PROJECT}`);
    if (projectLocked()) throw new Error('unity6.6 is open in the Unity editor (Temp/UnityLockfile). Close it and retry.');
    if (!/^[A-Za-z0-9._-]+$/.test(scene)) throw new Error(`unsafe scene name ${JSON.stringify(scene)}`);
    const minutes = Number(timeout_minutes);
    if (!(minutes >= 2 && minutes <= 40)) throw new Error('timeout_minutes must be 2-40');
    const minVel = Number(min_wheel_vel);
    if (!Number.isFinite(minVel)) throw new Error('min_wheel_vel is required');

    const sourceRel = `Assets/Scenes/${scene}.unity`;
    const destRel = `Assets/Scenes/${scene}-sentis.unity`;
    if (!fs.existsSync(path.join(PROJECT, sourceRel))) throw new Error(`source scene missing: ${sourceRel}`);
    const destAbs = path.join(PROJECT, destRel);
    if (fs.existsSync(destAbs) && !overwrite) throw new Error(`${destRel} already exists. Pass overwrite: true to replace it.`);

    let srcOnnx;
    if (onnx_path) {
      srcOnnx = path.resolve(onnx_path);
    } else {
      const rel = String(onnx_rel || '');
      if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new Error(`bad onnx_rel ${JSON.stringify(rel)}`);
      srcOnnx = path.join(SAVED_MODELS, ...rel.split('/'));
    }
    if (!fs.existsSync(srcOnnx)) throw new Error(`ONNX not found on this machine: ${srcOnnx}`);

    const steps = [];
    const shape = await checkOnnxShapes(srcOnnx);
    steps.push(shape.checked ? `onnx shape check 31 -> 2 (${shape.output})` : `onnx shape check skipped (${shape.reason})`);

    const streaming = path.join(PROJECT, 'Assets', 'StreamingAssets');
    fs.mkdirSync(streaming, { recursive: true });
    const policyOnnx = path.join(streaming, 'policy.onnx');
    fs.copyFileSync(srcOnnx, policyOnnx);
    steps.push(`copied ${srcOnnx} -> ${policyOnnx} (${fs.statSync(policyOnnx).size} bytes)`);
    const policyNote = note || `file ${path.basename(srcOnnx)}; minReverseWheelVel ${minVel}`;
    fs.writeFileSync(path.join(streaming, 'policy.source.txt'), `${policyNote}\nsource: ${srcOnnx}\n`, 'utf8');

    const logFile = path.join(PROJECT, 'Logs', 'sentis-scene.log');
    const stepsFile = path.join(PROJECT, 'Logs', 'sentis-scene-steps.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const exe = unityExe();
    const envPrefix = [
      `$env:SENTIS_SOURCE_SCENE = ${psQuote(sourceRel)}`,
      `$env:SENTIS_DEST_SCENE = ${psQuote(destRel)}`,
      `$env:SENTIS_ONNX = ${psQuote(srcOnnx)}`,
      `$env:SENTIS_MIN_WHEEL_VEL = '${minVel}'`,
      `$env:SENTIS_POLICY_NOTE = ${psQuote(policyNote)}`,
      `$env:SENTIS_OVERWRITE = '${overwrite ? '1' : '0'}'`,
    ].join('; ');
    const args = ['-batchmode', '-nographics', '-quit', '-projectPath', PROJECT, '-executeMethod', 'BuildSentisScene.Run', '-logFile', logFile];
    steps.push(`Unity ${exe} -executeMethod BuildSentisScene.Run`);
    const output = await powershell(
      ['-Command', `${envPrefix}; $p = Start-Process -FilePath ${psQuote(exe)} -ArgumentList @(${args.map(psQuote).join(', ')}) -PassThru -Wait; exit $p.ExitCode`],
      { timeoutMs: (minutes + 2) * 60 * 1000, signal },
    );

    const editorSteps = fs.existsSync(stepsFile) ? fs.readFileSync(stepsFile, 'utf8').trim() : '';
    if (!fs.existsSync(destAbs)) throw new Error(`Unity exited but ${destRel} is missing. Log: ${logFile}\n${editorSteps}`);
    const sentis = path.join(streaming, 'policy.sentis');
    if (!fs.existsSync(sentis)) throw new Error(`Unity exited but policy.sentis is missing. Log: ${logFile}\n${editorSteps}`);
    steps.push('editor steps follow');
    return {
      scene: destRel,
      source_scene: sourceRel,
      onnx: policyOnnx,
      sentis,
      min_reverse_wheel_vel: minVel,
      steps,
      editor_log: editorSteps,
      unity_stdout: String(output).trim().slice(-500),
    };
  },
};
