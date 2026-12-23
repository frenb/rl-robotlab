// Gym builds as GitHub release assets, the way scripts/install/Install.ps1
// downloads them: roboracer-gym-<Folder>.zip plus "<zip>.sha256", each zip
// holding one <Folder>/ directory with the player .exe at its top.
// Also rebuilds a Unity project and mirrors it over an existing UnityBinary
// folder so a paused car job can resume on the fixed build with no gym change.
// The builds, Unity and gh live on the Windows desktop, so the work itself is
// runner tasks (scripts/runner/tasks/gyms.mjs); this checks jobs and gyms around it.

import { z } from 'zod';
import { list, post } from '../api.js';
import { hostTask } from '../runner.js';
import { defineTool, confirmArg, isDuck, requireConfirm } from '../util.js';

const GITHUB_REPO = process.env.ROBORACER_GITHUB_REPO || 'frenb/rl-robotlab';
const INSTALLER_GYM_LISTS = 'scripts/install/Install.ps1 ($Gyms), seed/seed.json (gyms) and install.md (gym download step)';
const RESERVED_BUILD_NAMES = new Set(['latest', 'instances', 'release']);

/** Windows paths compared the way Windows does, on any platform. */
const samePath = (a, b) => String(a || '').replace(/\//g, '\\').toLowerCase() === String(b || '').replace(/\//g, '\\').toLowerCase();

async function activeCarJobs() {
  return (await list('/get_jobs'))
    .filter((j) => ['IN_PROGRESS', 'PAUSE_REQUESTED'].includes(j.status) && !isDuck(j))
    .map((j) => ({
      id: String(j._id),
      name: j.name || null,
      status: j.status,
      gym_file_path: j.gym_file_path || null,
      gym_name: j.gym_name || null,
    }));
}

export function register(server) {
  defineTool(server, 'list_releases', {
    title: 'List GitHub releases',
    description: `Releases of ${GITHUB_REPO} with their files, e.g. the gym and demo zips the installer downloads.`,
    readOnly: true,
    input: { limit: z.number().int().min(1).max(30).optional().describe('Default 10.') },
  }, ({ limit = 10 }) => hostTask('release.list', { limit }, { timeoutS: 300 }));

  defineTool(server, 'list_gym_builds', {
    title: 'List gym builds',
    description: 'Unity gym builds on the Windows machine (UnityBinary and unity/Builds), newest first, and whether each is '
      + 'already packaged in unity/Builds/release.',
    readOnly: true,
  }, () => hostTask('gym.list_builds', {}, { timeoutS: 300 }));

  defineTool(server, 'package_gym', {
    title: 'Package gym build',
    description: 'Zip a gym build as unity/Builds/release/roboracer-gym-<build>.zip plus .sha256, in the layout the installer '
      + 'expects (one <build>/ folder, player .exe at its top; Player.log and *_DoNotShip folders left out).',
    input: {
      build: z.string().optional().describe('Build folder name (list_gym_builds) or a path. Default: the newest build.'),
      overwrite: z.boolean().optional().describe('Rebuild the zip even if one exists. Default false (reuse it).'),
    },
  }, ({ build, overwrite }) => hostTask('gym.package', { build, overwrite }, { timeoutS: 1800 }));

  defineTool(server, 'add_gym_to_release', {
    title: 'Add gym to release',
    description: `Package a gym build (if needed) and upload the zip and .sha256 to a GitHub release of ${GITHUB_REPO}: an `
      + 'existing release (default v0.1), or a new one with create_release. Refuses to overwrite a same-named file unless '
      + 'replace. Then downloads it back from the public URL to check the checksum, and can register the build on the Gyms '
      + `tab. Does not edit the installer's gym lists (${INSTALLER_GYM_LISTS}); that is a code change. Large uploads take minutes.`,
    input: {
      build: z.string().optional().describe('Build folder name or path. Default: the newest build.'),
      tag: z.string().optional().describe('Release tag. Default v0.1.'),
      create_release: z.boolean().optional().describe('Create the release (and tag, from the default branch) if it does not exist.'),
      title: z.string().optional().describe('New release title. Default: the tag.'),
      notes: z.string().optional().describe('New release notes.'),
      prerelease: z.boolean().optional(),
      make_latest: z.boolean().optional().describe('New release: mark as Latest. Default true.'),
      replace: z.boolean().optional().describe('Overwrite files of the same name already on the release.'),
      repackage: z.boolean().optional().describe('Rebuild the zip even if one exists.'),
      verify: z.boolean().optional().describe('Download and checksum the uploaded zip. Default true.'),
      register_gym: z.boolean().optional().describe('Also add the build to the Gyms tab (skipped if a gym already points at it).'),
      gym_name: z.string().optional().describe('Gyms tab name. Default: the build name.'),
      gym_description: z.string().optional(),
    },
  }, async ({ register_gym, gym_name, gym_description, ...a }) => {
    const result = await hostTask('release.add_gym', a, { timeoutS: 2 * 3600 });
    if (register_gym) {
      const gyms = await list('/get_gyms');
      const existing = gyms.find((g) => samePath(g.file_path, result.exe));
      if (existing) {
        result.gym = { skipped: `gym ${existing._id} (${existing.name}) already points at this build` };
      } else {
        const res = await post('/add_gym', { name: gym_name || result.build, file_path: result.exe, description: gym_description || '' });
        result.gym = { created: String(res.insertedId), name: gym_name || result.build, file_path: result.exe };
      }
    }
    result.installer_note = `New installs only download gyms named in ${INSTALLER_GYM_LISTS}; add this one there to ship it.`;
    return result;
  });

  defineTool(server, 'rebuild_gym_inplace', {
    title: 'Build Unity gym and replace binary in place',
    description: 'Close the Unity Editor for the project if it is open, run scripts/Build-UnityClient.ps1, then robocopy /MIR '
      + 'the new build over an existing gym folder (typically under UnityBinary). Use this to ship a patched player into the '
      + 'same path a paused car job already points at so clients relaunch on the fixed build with no gym change. '
      + 'Pause the car job first (update_jobs action pause); supervisors detect the rebuilt stamp within ~10 s. '
      + 'Does not change Mongo gym docs or job gym_id.',
    destructive: true,
    input: {
      name: z.string().min(1).describe(
        'Build folder name under <unity_project>/Builds/ (Build-UnityClient -Name), e.g. '
        + 'real2sim2026.12.03-fences-Unity6.6-MuJoCo-v2-lockstep-0.4s.',
      ),
      replace: z.string().min(1).describe(
        'Existing gym folder to overwrite: UnityBinary folder name, absolute path to the folder (or .exe), or a gym id/name. '
        + 'Example: real2sim2026.11.30-fences-Unity6.6-MuJoCo-v1-lockstep-0.4s.',
      ),
      unity_project: z.enum(['unity', 'unity6.6']).optional()
        .describe('Which editor project to build. Default unity6.6.'),
      close_editor: z.boolean().optional()
        .describe('Stop Unity.exe processes that have this project open before building. Default true.'),
      overwrite_build: z.boolean().optional()
        .describe('Delete <unity_project>/Builds/<name> first if it already exists. Default false (Build-UnityClient refuses).'),
      require_paused: z.boolean().optional()
        .describe('Refuse while a car job is IN_PROGRESS (allow PAUSE_REQUESTED). Default true.'),
      timeout_minutes: z.number().int().min(5).max(180).optional()
        .describe('Kill the editor if the build is not done by then. Default 60.'),
    },
  }, async ({
    name,
    replace,
    unity_project = 'unity6.6',
    close_editor = true,
    overwrite_build = false,
    require_paused = true,
    timeout_minutes = 60,
  }) => {
    if (RESERVED_BUILD_NAMES.has(name) || /[<>:"|?*]/.test(name) || name.includes('..') || /[\\/]/.test(name)) {
      throw new Error(`unsafe or reserved build name ${JSON.stringify(name)}`);
    }
    const jobs = await activeCarJobs();
    const blocking = jobs.filter((j) => j.status === 'IN_PROGRESS');
    if (require_paused !== false && blocking.length) {
      throw new Error(
        `car job ${blocking.map((j) => j.id).join(', ')} is IN_PROGRESS; pause it first `
        + '(update_jobs action pause), wait until pause finishes, then retry — or pass require_paused: false',
      );
    }
    const raw = String(replace).trim();
    const gym = (await list('/get_gyms')).find((g) => String(g._id) === raw || String(g._id).endsWith(raw) || g.name === raw);
    const out = await hostTask('gym.rebuild', {
      name,
      replace: raw,
      gym: gym ? { id: String(gym._id), name: gym.name || null, file_path: gym.file_path || null } : null,
      unity_project,
      close_editor,
      overwrite_build,
      timeout_minutes,
    }, { timeoutS: (timeout_minutes + 40) * 60 });
    return {
      ...out,
      active_car_jobs: jobs,
      note: 'Supervisors poll desired gym ~every 10 s and relaunch when the source stamp changes. '
        + 'Confirm clients came back, then resume the paused job. Gym id / job gym_file_path stay the same.',
    };
  });

  defineTool(server, 'delete_release_asset', {
    title: 'Delete release file',
    description: `Remove one file from a GitHub release of ${GITHUB_REPO}. Installers that download it will fail. Requires confirm: true.`,
    destructive: true,
    input: { tag: z.string(), asset: z.string().describe('File name, e.g. roboracer-gym-<build>.zip.'), confirm: confirmArg },
  }, async ({ tag, asset, confirm }) => {
    requireConfirm(confirm, `Deleting ${asset} from release ${tag}`);
    return hostTask('release.delete_asset', { tag, asset }, { timeoutS: 120 });
  });
}
