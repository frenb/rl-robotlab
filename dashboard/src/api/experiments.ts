// Experiments (rl_agent/experiments): a control and arms compared on a
// metric fixed before anything runs. The experiment-engine service queues the
// jobs, decides and applies; these routes create experiments and turn user
// actions into status requests the engine carries out on its next tick.
import * as express from 'express';
import { capabilities } from './curricula';
import { HttpError, idFilter, intParam, iso, route } from './http';
import { CAR, Context, SUMMARY_PROJECTION, summarize } from './runs';

export const ACTIVE = ['queued', 'running', 'analyzing', 'cancel_requested', 'apply_requested', 'revert_requested'];
export const FINAL = ['rejected', 'proposed', 'applied', 'reverted', 'failed', 'cancelled'];
export const ACTIONS = ['start', 'cancel', 'accept', 'reject', 'revert', 'delete'];
const CHANGE_KEYS = ['reward_design_id', 'experiment_design_id', 'stage_settings', 'init_checkpoint'];
const LOWER_IS_BETTER: { [m: string]: boolean } = { fall_rate: true }; // rl_agent/experiments/model.py
const MAX_ARMS = 5;
const MAX_SEEDS = 10;

const owner = (row: any) => (row && row.robot) || CAR;
const num = (v: any) => typeof v === 'number' && isFinite(v);

/** Which actions apply to an experiment in its current status. */
export function experimentActions(exp: any): string[] {
  const s = exp.status;
  const out: string[] = [];
  if (s === 'draft') out.push('start');
  if (s === 'draft' || s === 'queued' || s === 'running') out.push('cancel');
  if (s === 'proposed') out.push('accept', 'reject');
  if (s === 'applied' && exp.apply && Array.isArray(exp.apply.revert)) out.push('revert');
  if (s === 'draft' || (FINAL.indexOf(s) >= 0 && s !== 'applied')) out.push('delete');
  return out;
}

/** Validates a create request against the robot's manifest, gyms and designs; returns the document. */
export async function validateExperiment(body: any, ctx: Context): Promise<{ doc: any; problems: string[] }> {
  const db = ctx.db();
  const problems: string[] = [];
  const b = body || {};
  const robot = ctx.robots().find((r) => r.id === b.robot) as any;
  if (!robot) return { doc: null, problems: [`unknown robot ${JSON.stringify(b.robot)}; use one of ${ctx.robots().map((r) => r.id).join(', ')}`] };
  const cap = capabilities(robot);
  if (robot.engine !== 'mjlab_rsl_rl' || !cap.budget_field || !cap.checkpoint_field) {
    problems.push(`${robot.id} can't run train_eval experiments yet (needs an mjlab robot with a budget and checkpoint field)`);
  }
  const kind = b.kind || 'design';
  if (kind !== 'design') problems.push(`kind ${kind} isn't supported yet; only design`);
  const title = String(b.title || '').trim();
  if (!title) problems.push('title is required');
  const hypothesis = String(b.hypothesis || '').trim();
  if (!hypothesis) problems.push('hypothesis is required: one sentence, written before running');

  const gymId = String(b.gym_id || b.gym || '');
  const gym = gymId ? await db.collection('gyms').findOne({ _id: gymId }) : null;
  if (!gymId) problems.push('gym_id is required (the task every arm trains on)');
  else if (!gym) problems.push(`gym ${gymId} not found`);
  else if (owner(gym) !== robot.id) problems.push(`gym ${gymId} belongs to ${owner(gym)}`);
  else if (gym.archived) problems.push(`gym ${gymId} is archived`);

  const budget = Number(b.budget);
  if (!Number.isInteger(budget) || budget < 1 || budget > 1000000) {
    problems.push(`budget must be a whole number of ${cap.budget_field || 'training units'} (1 to 1000000)`);
  }
  const seeds = b.seeds == null ? 3 : Number(b.seeds);
  if (!Number.isInteger(seeds) || seeds < 2 || seeds > MAX_SEEDS) problems.push(`seeds must be 2 to ${MAX_SEEDS}`);

  const metrics: string[] = cap.gate_metrics || [];
  const metricOk = (m: any, where: string) => {
    if (typeof m !== 'string' || !m) problems.push(`${where}: metric is required`);
    else if (metrics.length && metrics.indexOf(m) < 0) problems.push(`${where}: ${m} isn't reported for ${robot.id}; use one of ${metrics.join(', ')}`);
  };

  const checkChange = async (raw: any, where: string) => {
    const change = raw || {};
    if (typeof change !== 'object' || Array.isArray(change)) return problems.push(`${where}: change must be an object`), {};
    const out: any = {};
    for (const k of Object.keys(change)) {
      if (CHANGE_KEYS.indexOf(k) < 0) problems.push(`${where}: unknown change key ${k} (use ${CHANGE_KEYS.join(', ')})`);
    }
    for (const [key, coll] of [['reward_design_id', 'reward_designs'], ['experiment_design_id', 'experiment_designs']]) {
      if (!change[key]) continue;
      const row = await db.collection(coll).findOne(idFilter(String(change[key])), { projection: { robot: 1, name: 1, archived: 1 } });
      if (!row) problems.push(`${where}: ${key} ${change[key]} not found`);
      else if (owner(row) !== robot.id) problems.push(`${where}: ${key} "${row.name}" belongs to ${owner(row)}`);
      else out[key] = String(row._id);
    }
    if (change.stage_settings != null) {
      const settings = change.stage_settings;
      if (typeof settings !== 'object' || Array.isArray(settings)) problems.push(`${where}: stage_settings must be an object`);
      else {
        out.stage_settings = {};
        for (const k of Object.keys(settings)) {
          const spec = cap.stage_settings[k];
          const v = settings[k];
          if (!spec) { problems.push(`${where}: ${robot.id} has no stage setting ${k} (it has ${Object.keys(cap.stage_settings).join(', ') || 'none'})`); continue; }
          if (!num(v)) { problems.push(`${where}: ${k} must be a number`); continue; }
          if (spec.integer && !Number.isInteger(v)) problems.push(`${where}: ${k} must be a whole number`);
          if (num(spec.min) && v < spec.min) problems.push(`${where}: ${k} must be at least ${spec.min}`);
          if (num(spec.max) && v > spec.max) problems.push(`${where}: ${k} must be at most ${spec.max}`);
          out.stage_settings[k] = v;
        }
        if (!Object.keys(out.stage_settings).length) delete out.stage_settings;
      }
    }
    if (change.init_checkpoint) {
      if (!/model_\d+\.pt$/.test(String(change.init_checkpoint))) problems.push(`${where}: init_checkpoint must be a model_<N>.pt checkpoint`);
      else out.init_checkpoint = String(change.init_checkpoint);
    }
    return out;
  };

  const control = b.control || {};
  const arms = Array.isArray(b.arms) ? b.arms : [];
  if (!arms.length || arms.length > MAX_ARMS) problems.push(`arms: give 1 to ${MAX_ARMS} arms besides the control`);
  const all = [{ label: String(control.label || 'control'), change: await checkChange(control.change, 'control') }];
  for (let i = 0; i < arms.length && i < MAX_ARMS; i++) {
    all.push({ label: String((arms[i] && arms[i].label) || `arm ${i + 1}`), change: await checkChange(arms[i] && arms[i].change, `arm ${i + 1}`) });
  }
  const labels = all.map((a) => a.label);
  if (new Set(labels).size !== labels.length) problems.push('arm labels must be unique');
  const canon = (v: any): any => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.keys(v).sort().map((k) => [k, canon(v[k])]) : v);
  const shapes = all.map((a) => JSON.stringify(canon(a.change)));
  shapes.forEach((s, i) => {
    const j = shapes.indexOf(s);
    if (j !== i) problems.push(`${labels[i]} is the same change as ${labels[j]}`);
  });

  const p = b.plan || {};
  metricOk(p.primary_metric, 'plan.primary_metric');
  const direction = p.direction || (LOWER_IS_BETTER[p.primary_metric] ? 'lower' : 'higher');
  if (direction !== 'higher' && direction !== 'lower') problems.push('plan.direction must be higher or lower');
  const minEffect = p.min_effect == null ? 0 : Number(p.min_effect);
  if (!num(minEffect) || minEffect < 0) problems.push('plan.min_effect must be a number >= 0, in the metric\'s units');
  const auto = p.auto_threshold == null ? null : Number(p.auto_threshold);
  if (auto !== null && (!num(auto) || auto < minEffect)) problems.push('plan.auto_threshold must be a number >= min_effect, or null to never auto-apply');
  const alpha = p.alpha == null ? 0.05 : Number(p.alpha);
  if (!num(alpha) || alpha <= 0 || alpha > 0.5) problems.push('plan.alpha must be in (0, 0.5]');
  const guardrails = (Array.isArray(p.guardrails) ? p.guardrails : []).map((g: any, i: number) => {
    metricOk(g && g.metric, `plan.guardrails[${i}]`);
    const max = Number(g && g.max_regression);
    if (!num(max) || max < 0) problems.push(`plan.guardrails[${i}].max_regression must be a number >= 0`);
    const out: any = { metric: g && g.metric, max_regression: max };
    if (g && g.direction) {
      if (g.direction !== 'higher' && g.direction !== 'lower') problems.push(`plan.guardrails[${i}].direction must be higher or lower`);
      out.direction = g.direction;
    }
    return out;
  });
  const evalOpts: any = {};
  if (p.eval && p.eval.fallen_probability != null) {
    const f = Number(p.eval.fallen_probability);
    if (!num(f) || f < 0 || f > 1) problems.push('plan.eval.fallen_probability must be between 0 and 1');
    evalOpts.fallen_probability = f;
  }
  const by = (b.origin && b.origin.by) || 'user';
  if (['user', 'assistant', 'madscientist'].indexOf(by) < 0) problems.push('origin.by must be user, assistant or madscientist');

  const now = new Date();
  return {
    problems,
    doc: {
      title: title.slice(0, 200), robot: robot.id, kind, hypothesis: hypothesis.slice(0, 2000),
      gym_id: gymId, budget, seeds,
      control: all[0], arms: all.slice(1),
      plan: { primary_metric: p.primary_metric, direction, min_effect: minEffect, auto_threshold: auto, alpha,
        guardrails, eval: evalOpts, evaluator: 'train_eval' },
      status: b.start === false ? 'draft' : 'queued',
      jobs: [], results: null, decision: null, apply: null, error: null,
      origin: { ...(b.origin || {}), by },
      created_at: now, updated_at: now,
    },
  };
}

function brief(e: any) {
  const jobs: any[] = Array.isArray(e.jobs) ? e.jobs : [];
  const n = 1 + (Array.isArray(e.arms) ? e.arms.length : 0);
  const decision = e.decision || null;
  return {
    id: String(e._id), title: e.title || null, robot: e.robot || null, kind: e.kind || 'design', status: e.status,
    hypothesis: e.hypothesis || null, gym_id: e.gym_id || null, budget: e.budget || null, seeds: e.seeds || null,
    arms: [e.control, ...(e.arms || [])].map((a: any) => (a && a.label) || null),
    primary_metric: e.plan ? e.plan.primary_metric : null, direction: e.plan ? e.plan.direction : null,
    slots: n * (e.seeds || 0), reused: jobs.filter((j) => j.role === 'train' && j.reused_from).length,
    decision: decision ? {
      verdict: decision.verdict || null, arm: decision.arm != null ? decision.arm : null, reason: decision.reason || null,
      decided_by: decision.decided_by || null, at: iso(decision.at),
    } : null,
    error: e.error || null, waiting: e.waiting || null, origin: e.origin || null,
    created_at: iso(e.created_at), started_at: iso(e.started_at), ended_at: iso(e.ended_at), updated_at: iso(e.updated_at),
    actions: experimentActions(e),
  };
}

export function mountExperiments(api: express.Router, ctx: Context, db: () => any) {
  const coll = () => db().collection('experiments');
  const get = async (id: string) => {
    const e = await coll().findOne(idFilter(id));
    if (!e) throw new HttpError(404, `experiment ${id} not found`);
    return e;
  };

  api.get('/experiments', route(async (req) => {
    const and: any[] = [];
    const robot = String(req.query.robot || '');
    if (robot) and.push({ robot });
    const status = String(req.query.status || '');
    if (status === 'active') and.push({ status: { $in: ACTIVE } });
    else if (status) and.push({ status: { $in: status.split(',') } });
    const limit = intParam(req.query.limit, 50, 1, 200);
    const rows = await coll().find(and.length ? { $and: and } : {}, { projection: { samples: 0, results: 0, resolved: 0 } })
      .sort({ created_at: -1, _id: -1 }).limit(limit).toArray();
    const counts: any = {};
    (await coll().aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]).toArray())
      .forEach((r: any) => { counts[r._id] = r.n; });
    return { items: rows.map(brief), counts };
  }));

  api.get('/experiments/:id', route(async (req) => {
    const e = await get(req.params.id);
    const jobs: any[] = Array.isArray(e.jobs) ? e.jobs : [];
    const rows = jobs.length
      ? await db().collection('jobs').find({ $or: jobs.map((j) => idFilter(String(j.job_id))) }, { projection: SUMMARY_PROJECTION }).toArray()
      : [];
    const byId: any = {};
    rows.forEach((j: any) => { byId[String(j._id)] = j; });
    const gym = e.gym_id ? await db().collection('gyms').findOne({ _id: e.gym_id }, {
      projection: { name: 1, task_id: 1, default_reward_design_id: 1, default_experiment_design_id: 1,
        default_stage_settings: 1, default_init_checkpoint: 1, defaults_from: 1 } }) : null;
    return {
      ...brief(e),
      control: e.control, arm_changes: e.arms || [], plan: e.plan || null, resolved: e.resolved || null,
      results: e.results || null, apply: e.apply || null,
      jobs: jobs.map((j) => ({
        arm: j.arm, seed: j.seed, role: j.role, job_id: String(j.job_id), reused_from: j.reused_from || null,
        job: byId[String(j.job_id)] ? summarize(ctx, byId[String(j.job_id)]) : null,
      })),
      gym: gym ? { id: String(gym._id), name: gym.name || null, task_id: gym.task_id || null,
        defaults_from: gym.defaults_from || null, default_stage_settings: gym.default_stage_settings || null,
        default_reward_design_id: gym.default_reward_design_id || null,
        default_experiment_design_id: gym.default_experiment_design_id || null } : null,
    };
  }));

  /** Create (and by default queue) an experiment. ``dry_run`` only validates. */
  api.post('/experiments', express.json({ limit: '256kb' }), route(async (req) => {
    const { doc, problems } = await validateExperiment(req.body, ctx);
    if (problems.length) throw new HttpError(400, problems[0], { problems });
    if (req.body && req.body.dry_run) return { ok: true, dry_run: true, experiment: { ...doc, created_at: undefined, updated_at: undefined } };
    const ins = await coll().insertOne(doc);
    return { ok: true, id: String(ins.insertedId), status: doc.status };
  }));

  api.post('/experiments/:id/action', express.json(), route(async (req) => {
    const action = String((req.body && req.body.action) || '');
    if (ACTIONS.indexOf(action) < 0) throw new HttpError(400, `action must be one of ${ACTIONS.join(', ')}`);
    const e = await get(req.params.id);
    if (experimentActions(e).indexOf(action) < 0) {
      throw new HttpError(409, `can't ${action} an experiment that is ${e.status}`);
    }
    const now = new Date();
    const guard = { _id: e._id, status: e.status };
    const reason = String((req.body && req.body.reason) || '').slice(0, 1000);
    let set: any;
    if (action === 'delete') {
      await coll().deleteOne(guard);
      return { ok: true, deleted: true };
    } else if (action === 'start') set = { status: 'queued' };
    else if (action === 'cancel') set = e.status === 'draft' ? { status: 'cancelled', ended_at: now } : { status: 'cancel_requested' };
    else if (action === 'accept') {
      const arms = 1 + (e.arms || []).length;
      const arm = req.body && req.body.arm != null ? Number(req.body.arm) : (e.decision || {}).arm;
      if (!Number.isInteger(arm) || arm < 1 || arm >= arms) throw new HttpError(400, `arm must be 1 to ${arms - 1}`);
      set = { status: 'apply_requested', decision: { ...(e.decision || {}), arm, user_reason: reason || null } };
    } else if (action === 'reject') {
      set = { status: 'rejected', ended_at: now, decision: { ...(e.decision || {}), verdict: 'rejected', decided_by: 'user',
        reason: reason || 'rejected by user', proposed_reason: (e.decision || {}).reason || null, at: now } };
    } else set = { status: 'revert_requested', error: null };
    const r = await coll().updateOne(guard, { $set: { ...set, updated_at: now } });
    if (!r.matchedCount) throw new HttpError(409, 'the experiment changed meanwhile; reload and try again');
    return { ok: true, status: set.status };
  }));
}
