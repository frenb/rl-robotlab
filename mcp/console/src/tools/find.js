// find_in_lab: "where is X?" for the chat. Reads a plain question ("where is the reward spec for
// Unitree G1"), works out the robot and the kind of thing asked for, searches every collection the
// console has, and returns each match with the app link that shows it, or a note when it has no
// page of its own. When nothing matches it says so and returns the closest things instead.
import { z } from 'zod';
import { get, list } from '../api.js';
import { defineTool, robotOf, truncate } from '../util.js';

// Kinds, with the words that ask for them. Longer phrases first: "reward spec" before "reward".
export const KINDS = [
  ['reward_spec', /\breward[- ]?specs?\b|\bspecs?\b/],
  ['experiment_design', /\bexperiment[- ]?designs?\b|\bhyper-?param(eter)?s?\b|\btraining settings\b/],
  ['curriculum_run', /\bcurricul(um|a) runs?\b/],
  ['reward_design', /\breward[- ]?designs?\b|\breward (functions?|code|terms?)\b|\brewards?\b/],
  ['experiment', /\bexperiments?\b|\ba\/b\b|\bab tests?\b/],
  ['curriculum', /\bcurricul(um|a|ums)\b/],
  ['gym', /\bgyms?\b|\bcourses?\b|\btasks?\b|\benvironments?\b|\btracks?\b|\bterrains?\b/],
  ['demo', /\bdemos?\b|\bdemonstrations?\b|\btfrecords?\b/],
  ['model', /\bmodels?\b|\bcheckpoints?\b|\bpolic(y|ies)\b|\bonnx\b/],
  ['run', /\bruns?\b|\bjobs?\b|\btrainings?\b|\bevals?\b|\bevaluations?\b/],
  ['proposal', /\bproposals?\b|\bsmart-?e ideas?\b/],
];

// App pages by what people call them.
export const PAGES = [
  { name: 'Leaderboard', link: '/app/models?view=leaderboard', words: /\bleader-?board\b|\branking\b/ },
  { name: 'New run', link: '/app/runs/new', words: /\bnew run\b|\blaunch\b|\bstart (a )?(run|training)\b/ },
  { name: 'Runs (job queue)', link: '/app/runs', words: /\bqueue\b|\bruns page\b|\ball runs\b/ },
  { name: 'Models', link: '/app/models', words: /\bmodels page\b|\ball models\b|\bcheckpoints page\b/ },
  { name: 'Compare', link: '/app/compare', words: /\bcompare\b/ },
  { name: 'Gyms', link: '/app/gyms', words: /\bgyms page\b|\ball gyms\b|\bgym collection\b/ },
  { name: 'Curricula', link: '/app/curricula', words: /\bcurricula page\b|\ball curricula\b/ },
  { name: 'Design: reward specs', link: '/app/design/specs', words: /\breward specs? (tab|page)\b|\bdesign (tab|page)\b/ },
  { name: 'Design: experiment designs', link: '/app/design/experiments', words: /\bexperiment designs? (tab|page)\b/ },
  { name: 'Design: demos', link: '/app/design/demos', words: /\bdemos? (tab|page)\b/ },
  { name: 'Insights (weakness map)', link: '/app/insights', words: /\binsights?\b|\bweakness\b|\bhot-?spots?\b|\bwhere (it|the car) crash/ },
  { name: 'Lab: SMART-E proposals', link: '/app/lab', words: /\blab\b|\bproposals page\b|\bsmart-?e\b/ },
  { name: 'Lab: experiments', link: '/app/lab?tab=experiments', words: /\bexperiments (tab|page)\b|\ball experiments\b/ },
  { name: 'Lab: skills', link: '/app/lab?tab=skills', words: /\bskills?\b/ },
  { name: 'System (services, logs, disk)', link: '/app/system', words: /\bsystem\b|\bservices?\b|\bdisk\b|\bcontainers?\b|\blogs page\b/ },
  { name: 'Home', link: '/app/', words: /\bhome\b|\bdashboard home\b|\bhangar\b/ },
];

const STOP = new Set(('where whereis wheres is are was the a an for of to find finding show me my i can could see look looking '
  + 'at in on which what whats there any with about please do does did it its this that these those page pages ui app link '
  + 'open go get gets give view tab one ones all some from by and or latest newest recent current last first best new our').split(' '));
// Words in robot names that don't pick a robot on their own.
const GENERIC = new Set(['unitree', 'limx', 'open', 'mini', 'stanford', 'v3', 'car', 'mujoco', 'the']);

const norm = (s) => String(s ?? '').toLowerCase();

/** Which robot a question names, by id ("g1"), full name ("Unitree G1") or a distinctive word of it ("aliengo"). */
export function matchRobot(text, robots) {
  const t = ` ${norm(text).replace(/[^a-z0-9_]+/g, ' ')} `;
  let best = null;
  for (const r of robots) {
    const names = [r.id, r.id.replace(/_/g, ' '), norm(r.display_name).replace(/[^a-z0-9_]+/g, ' ').trim()];
    for (const w of norm(r.display_name).split(/[^a-z0-9_]+/)) if (w.length > 1 && !GENERIC.has(w)) names.push(w);
    if (r.id === 'roboracer') names.push('car', 'jetracer unity');
    for (const n of names) {
      if (n && t.includes(` ${n} `) && (!best || n.length > best.len)) best = { id: r.id, name: r.display_name || r.id, len: n.length, said: n };
    }
  }
  return best;
}

/** Split a question into robot, kinds of thing and the remaining search words. */
export function parseQuery(query, robots = []) {
  let text = ` ${norm(query)} `;
  const robot = matchRobot(text, robots);
  if (robot) text = text.replace(new RegExp(`\\b${robot.said.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), ' ');
  if (robot && robot.id !== robot.name) text = text.replace(norm(robot.name), ' ');
  const kinds = [];
  for (const [kind, re] of KINDS) {
    if (re.test(text)) {
      kinds.push(kind);
      text = text.replace(new RegExp(re.source, 'g'), ' ');
    }
  }
  const pages = PAGES.filter((p) => p.words.test(` ${norm(query)} `));
  for (const p of pages) text = text.replace(new RegExp(p.words.source, 'g'), ' ');
  const terms = text.split(/[^a-z0-9_.:-]+/).map((w) => w.replace(/^[.:-]+|[.:-]+$/g, '')).filter((w) => w && !STOP.has(w) && !GENERIC.has(w));
  return { robot, kinds, terms, pages };
}

/** All terms must appear somewhere; ones in the name count more. -1 when a term is missing. */
export function scoreText(terms, name, rest = '') {
  if (!terms.length) return 0;
  const n = norm(name);
  const all = `${n} ${norm(rest)}`;
  let score = 0;
  for (const term of terms) {
    if (n.includes(term)) score += 3;
    else if (all.includes(term)) score += 1;
    else return -1;
  }
  if (n === terms.join(' ')) score += 5;
  return score;
}

const idOf = (row) => String(row._id ?? row.id ?? '');
const when = (row) => row.updated_at || row.created_at || row.create_date || row.ended_at || null;
const enc = encodeURIComponent;

/** Every searchable thing of one kind, as { kind, id, name, robot, text, link | where, updated_at }. */
async function collect(kind, { robot, terms }) {
  const longest = [...terms].sort((a, b) => b.length - a.length)[0];
  const forRobot = (row) => !robot || robotOf(row) === robot;
  switch (kind) {
    case 'reward_spec':
      return (await get('/get_design_specs', { brief: 1 })).specs
        .filter((s) => !s.archived && (!robot || (s.robots || []).includes(robot)))
        .map((s) => ({ kind, id: s._id, name: s.name, robot: (s.robots || []).join(', '), text: `${s.source_task || ''} ${s.source_design || ''}`, link: `/app/design/specs/${s._id}`, updated_at: s.updated_at }));
    case 'reward_design':
      return (await list('/get_reward_designs')).filter((r) => !r.archived && forRobot(r)).map((r) => {
        const spec = /^spec:([^:]+):/.exec(idOf(r));
        return spec
          ? { kind, id: idOf(r), name: r.name, robot: robotOf(r), text: r.description, link: `/app/design/specs/${spec[1]}`, updated_at: when(r) }
          : { kind, id: idOf(r), name: r.name, robot: robotOf(r), text: `${r.description || ''} ${idOf(r)}`, updated_at: when(r),
            where: 'Hand-written reward design: it has no page of its own. Its code is on the Config tab of any run that trained with it, and on the Reward code card of its models.' };
      });
    case 'experiment_design':
      return (await list('/get_experiment_designs')).filter((r) => !r.archived && forRobot(r))
        .map((r) => ({ kind, id: idOf(r), name: r.name, robot: robotOf(r), text: `${r.description || ''} ${idOf(r)}`, link: `/app/design/experiments/${enc(idOf(r))}`, updated_at: when(r) }));
    case 'gym':
      return (await list('/get_gyms')).filter((g) => !g.archived && forRobot(g))
        .map((g) => ({ kind, id: idOf(g), name: g.name, robot: robotOf(g), text: `${g.task_id || ''} ${g.skill || ''} ${g.description || ''} ${idOf(g)}`, link: `/app/gyms?gym=${enc(idOf(g))}`, updated_at: when(g) }));
    case 'demo':
      if (robot && robot !== 'roboracer') return [];
      return (await list('/get_demos')).filter((d) => !d.archived)
        .map((d) => ({ kind, id: idOf(d), name: d.description || d.course || idOf(d), robot: 'roboracer', text: `${d.course || ''} ${d.gym_name || ''} ${idOf(d)}`, link: `/app/design/demos/${idOf(d)}`, updated_at: when(d) }));
    case 'curriculum':
      return (await list('/get_curricula')).filter((c) => !c.archived && forRobot(c))
        .map((c) => ({ kind, id: idOf(c), name: c.name, robot: robotOf(c), text: `${c.description || ''} ${idOf(c)}`, link: `/app/curricula/${idOf(c)}`, updated_at: when(c) }));
    case 'curriculum_run':
      return (await list('/get_curriculum_runs')).filter(forRobot)
        .map((r) => ({ kind, id: idOf(r), name: `${r.curriculum_name || 'curriculum'} (run, ${norm(r.status)})`, robot: robotOf(r), text: idOf(r), link: `/app/curricula/runs/${idOf(r)}`, updated_at: when(r) }));
    case 'experiment':
      return ((await get('/api/v1/experiments', { robot, limit: 200 })).items || [])
        .map((e) => ({ kind, id: idOf(e), name: e.title, robot: e.robot, text: `${e.hypothesis || ''} ${e.status || ''} ${idOf(e)}`, link: `/app/lab/experiments/${idOf(e)}`, updated_at: when(e) }));
    case 'proposal':
      return ((await get('/api/v1/lab/proposals', { q: longest, limit: 50 })).items || [])
        .map((p) => ({ kind, id: idOf(p), name: p.title || '(untitled)', robot: p.robot || '', text: `${p.hypothesis || ''} ${p.status || ''}`, link: `/app/lab/${idOf(p)}`, updated_at: when(p) }));
    case 'run':
      return ((await get('/api/v1/runs', { q: longest, robot, limit: longest ? 50 : 10 })).items || [])
        .map((r) => ({ kind, id: r.id, name: r.name || r.gym_name || r.task_id || r.id, robot: r.robot,
          text: `${r.job_type || ''} ${norm(r.status)} ${r.gym_name || ''} ${r.task_id || ''} ${r.reward_design_name || ''} ${r.curriculum_name || ''} ${r.curriculum_stage_name || ''} ${r.id}`,
          link: `/app/runs/${r.id}`, updated_at: r.ended_at || r.created_at }));
    case 'model':
      return ((await get('/api/v1/models', { q: longest, robot, limit: longest ? 50 : 10 })).items || [])
        .map((m) => ({ kind, id: m.id, name: m.label || m.id, robot: m.robot,
          text: `${m.task_id || ''} ${m.course || ''} ${m.reward_design?.name || ''} ${m.run?.name || ''} ${m.id}`,
          link: `/app/models/${m.id}`, updated_at: m.created_at }));
    default:
      return [];
  }
}

const ALL_KINDS = KINDS.map(([k]) => k);
// Kinds close enough to offer when the one asked for has nothing.
const RELATED = { reward_spec: ['reward_design'], reward_design: ['reward_spec'], experiment_design: ['experiment'], experiment: ['experiment_design', 'proposal'], curriculum: ['curriculum_run'], curriculum_run: ['curriculum'], model: ['run'], run: ['model'], gym: ['demo'], demo: ['gym'], proposal: ['experiment'] };

async function search(kinds, ctx, max) {
  const settled = await Promise.allSettled(kinds.map((k) => collect(k, ctx)));
  const problems = [];
  const rows = [];
  settled.forEach((s, i) => (s.status === 'fulfilled' ? rows.push(...s.value) : problems.push(`${kinds[i]}: ${s.reason?.message || s.reason}`)));
  const scored = rows
    .map((r) => ({ r, s: scoreText(ctx.terms, r.name, r.text) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || String(b.r.updated_at || '').localeCompare(String(a.r.updated_at || '')));
  return { total: scored.length, items: scored.slice(0, max).map(({ r }) => shape(r)), problems };
}

function shape(r) {
  const out = { kind: r.kind, name: r.name, robot: r.robot || undefined, id: r.id };
  if (r.link) out.link = r.link;
  if (r.where) out.where = r.where;
  if (r.updated_at) out.updated_at = r.updated_at;
  if (r.text && r.kind !== 'run' && r.kind !== 'model') out.about = truncate(String(r.text).trim(), 140);
  return out;
}

/** A hand-written reward design has no page: point at the newest run that trained with it (its Config tab shows the code). */
async function linkDesignRuns(items) {
  await Promise.all(items.filter((x) => x.kind === 'reward_design' && !x.link).slice(0, 5).map(async (x) => {
    try {
      const runs = (await get('/api/v1/runs', { q: x.name, robot: x.robot, limit: 5 })).items || [];
      const run = runs.find((r) => r.reward_design_name === x.name);
      if (run) {
        x.link = `/app/runs/${run.id}?tab=config`;
        x.link_label = `newest run that trained with it (Config tab shows the code): ${run.name || run.id}`;
      }
    } catch { /* the note in where still applies */ }
  }));
}

export function register(server) {
  defineTool(server, 'find_in_lab', {
    title: 'Find something in the lab',
    description: 'Answers "where is X?": give the user\'s words as they typed them (e.g. "where is the reward spec for Unitree G1", '
      + '"G1 stairs curriculum", "arm swing run", "leaderboard", or an id\'s last 8 characters). Works out the robot (by id or '
      + 'name) and the kind of thing (reward spec or design, experiment design, gym, demo, curriculum or its run, experiment, '
      + 'proposal, run, model, or an app page), searches them all, and returns found: each match with its app link (link) or, '
      + 'for things without a page, where to look (where). When nothing matches, found is empty and closest lists the nearest '
      + 'things (the same kind for other robots, or related kinds for this robot). Reply with the link(s) as markdown links, '
      + 'or say plainly that it is not in the lab and offer the closest.',
    readOnly: true,
    input: {
      query: z.string().min(1).describe('What the user is looking for, in their words.'),
      robot: z.string().optional().describe('Robot id to restrict to, when the words do not name one (e.g. the robot on the user\'s page).'),
      kinds: z.array(z.enum(ALL_KINDS)).optional().describe('Restrict to these kinds; default: the kinds the words ask for, else all.'),
      limit: z.number().int().min(1).max(25).optional().describe('Matches to return. Default 8.'),
    },
  }, async ({ query, robot, kinds, limit = 8 }) => {
    const robots = ((await get('/api/v1/robots').catch(() => ({ robots: [] }))).robots || []).map((r) => ({ id: r.id, display_name: r.display_name }));
    const parsed = parseQuery(query, robots);
    const robotId = parsed.robot?.id || (robot && robots.some((r) => r.id === robot) ? robot : undefined);
    const asked = kinds?.length ? kinds : parsed.kinds;
    const searchKinds = asked.length ? asked : ALL_KINDS.filter((k) => k !== 'proposal' || parsed.terms.length);
    const ctx = { robot: robotId, terms: parsed.terms };
    const understood = {
      robot: robotId ? `${robotId}${parsed.robot ? ` (from "${parsed.robot.said}")` : ' (from the robot argument)'}` : 'any',
      kinds: asked.length ? asked : 'any',
      words: parsed.terms,
    };

    // A bare page request ("where is the leaderboard") needs no search.
    if (!asked.length && !parsed.terms.length && parsed.pages.length) {
      return { understood, found: [], pages: parsed.pages.map(({ name, link }) => ({ name, link })) };
    }

    const found = await search(searchKinds, ctx, limit);
    const out = { understood, found: found.items };
    if (found.total > found.items.length) out.more = `${found.total - found.items.length} more match; narrow the words or pass kinds/robot.`;
    if (parsed.pages.length) out.pages = parsed.pages.map(({ name, link }) => ({ name, link }));

    if (!found.items.length) {
      // Nothing: related kinds for this robot (a G1 reward design when it has no reward spec), then the same kind
      // for other robots, then the words alone anywhere.
      const tries = [];
      const related = [...new Set(asked.flatMap((k) => RELATED[k] || []))].filter((k) => !asked.includes(k));
      if (related.length) tries.push({ label: `${related.join(', ')}${robotId ? ` for ${robotId}` : ''}`, kinds: related, ctx });
      if (robotId && asked.length) tries.push({ label: `${asked.join(', ')} for other robots`, kinds: asked, ctx: { ...ctx, robot: undefined } });
      if (parsed.terms.length && asked.length) tries.push({ label: 'any kind matching the words', kinds: ALL_KINDS, ctx });
      for (const t of tries) {
        const near = await search(t.kinds, t.ctx, 6);
        if (near.items.length) {
          out.closest = { what: t.label, total: near.total, items: near.items };
          break;
        }
      }
      out.not_found = `No ${asked.length ? asked.join(' or ') : 'match'}${robotId ? ` for ${robotId}` : ''}${parsed.terms.length ? ` matching "${parsed.terms.join(' ')}"` : ''}.`;
    }
    await linkDesignRuns([...out.found, ...(out.closest?.items || [])]);
    if (found.problems.length) out.problems = found.problems;
    return out;
  });
}
