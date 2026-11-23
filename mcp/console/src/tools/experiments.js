import { z } from 'zod';
import { get, post } from '../api.js';
import { defineTool, resolveRow, robotArg } from '../util.js';

const changeSchema = z.object({
  reward_design_id: z.string().optional().describe('Reward design (list_reward_designs). Omit: the task\'s own reward.'),
  experiment_design_id: z.string().optional().describe('Experiment design (list_experiment_designs). Omit: trainer defaults.'),
  stage_settings: z.record(z.number()).optional()
    .describe('Robot stage settings (get_curriculum_capabilities), e.g. {"jump_start_by_update": 1} for openbeni.'),
  init_checkpoint: z.string().optional().describe('Warm start from a model_<N>.pt checkpoint.'),
}).describe('What this arm runs. Anything omitted uses the task and trainer defaults.');

const armSchema = z.object({ label: z.string().describe('Short name shown in results, e.g. "early jumps".'), change: changeSchema });

async function resolveId(id) {
  const { items } = await get('/api/v1/experiments', { limit: 200 });
  return resolveRow(items.map((e) => ({ ...e, _id: e.id })), id, 'experiment')._id;
}

export function register(server) {
  defineTool(server, 'create_experiment', {
    title: 'Create experiment',
    description: 'Compare a control with 1-5 arms by training each on the same task and budget with several seeds, '
      + 'evaluating every run, and deciding on a metric fixed now. The jobs run at idle priority: only when nothing '
      + 'else is queued. Each arm differs by reward design, experiment design, stage settings or warm start. '
      + 'Verdict: rejected (no real improvement), proposed (you accept or reject), or applied automatically when '
      + 'the confidence interval\'s lower end clears auto_threshold. Applying makes the winning arm the gym\'s '
      + 'default. MicroDuck and OpenBeni only. Use dry_run to validate first.',
    input: {
      robot: robotArg.describe('microduck or openbeni.'),
      title: z.string(),
      hypothesis: z.string().describe('One sentence, written before running: what you expect and why.'),
      gym_id: z.string().describe('Gym every arm trains on (list_gyms), e.g. openbeni:Beni-Jump-Flat.'),
      budget: z.number().int().positive().describe('Training budget per run in the robot\'s unit (mjlab: PPO iterations).'),
      seeds: z.number().int().min(2).max(10).optional().describe('Runs per arm (default 3). More seeds narrow the interval.'),
      control: armSchema.describe('The current version, usually the gym\'s defaults.'),
      arms: z.array(armSchema).min(1).max(5),
      plan: z.object({
        primary_metric: z.string().describe('A gate metric of the robot (get_curriculum_capabilities), e.g. jump_landing_rate, fall_rate.'),
        direction: z.enum(['higher', 'lower']).optional().describe('Which way is better. Default: lower for fall_rate, else higher.'),
        min_effect: z.number().min(0).optional().describe('Smallest improvement that counts, in metric units (default 0).'),
        auto_threshold: z.number().nullable().optional()
          .describe('Apply automatically when the interval\'s lower end clears this. Omit or null: always propose.'),
        guardrails: z.array(z.object({
          metric: z.string(), max_regression: z.number().min(0).describe('Largest allowed worsening vs the control, in metric units.'),
          direction: z.enum(['higher', 'lower']).optional(),
        })).optional(),
        alpha: z.number().optional().describe('Significance level, Holm-corrected across arms (default 0.05).'),
        eval: z.object({ fallen_probability: z.number().min(0).max(1).optional() }).optional(),
      }),
      start: z.boolean().optional().describe('false saves a draft; default queues it now.'),
      dry_run: z.boolean().optional().describe('Validate and return the document without saving.'),
    },
  }, async (args) => post('/api/v1/experiments', { ...args, origin: { by: 'assistant' } }));

  defineTool(server, 'list_experiments', {
    title: 'List experiments',
    description: 'Experiments, newest first, with status (draft, queued, running, analyzing, proposed, applied, rejected, '
      + 'reverted, failed, cancelled), arms, primary metric and verdict.',
    readOnly: true,
    input: {
      robot: robotArg.optional(),
      status: z.string().optional().describe('"active", or a comma list of statuses.'),
      limit: z.number().int().min(1).max(200).optional(),
    },
  }, async ({ robot, status, limit }) => get('/api/v1/experiments', { robot, status, limit }));

  defineTool(server, 'get_experiment', {
    title: 'Get experiment',
    description: 'One experiment: plan, arms, every job with its status, per-arm results (mean, sd, per-seed values), '
      + 'effects with confidence intervals and adjusted p-values, guardrail checks, the decision and what applying changed.',
    readOnly: true,
    input: { id: z.string().describe('Experiment id or its last 8 characters.') },
  }, async ({ id }) => get(`/api/v1/experiments/${await resolveId(id)}`));

  defineTool(server, 'decide_experiment', {
    title: 'Decide experiment',
    description: 'accept a proposed experiment (applies the winning arm, or the arm you name, as the gym default), '
      + 'reject it, start a draft, cancel a queued or running one (cancels its jobs), or delete a finished or draft one.',
    input: {
      id: z.string(),
      action: z.enum(['accept', 'reject', 'start', 'cancel', 'delete']),
      arm: z.number().int().min(1).optional().describe('accept: arm index to apply (1 = first arm). Default: the proposed winner.'),
      reason: z.string().optional(),
    },
  }, async ({ id, action, arm, reason }) => post(`/api/v1/experiments/${await resolveId(id)}/action`, { action, arm, reason }));

  defineTool(server, 'revert_experiment', {
    title: 'Revert experiment',
    description: 'Undo an applied experiment: restores the gym defaults it replaced. Refused when a later change has '
      + 'replaced them since.',
    input: { id: z.string() },
  }, async ({ id }) => post(`/api/v1/experiments/${await resolveId(id)}/action`, { action: 'revert' }));
}
