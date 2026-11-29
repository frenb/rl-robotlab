import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobsInResult, jobUpdates, noteContext, noteJobs, updatesBlock, watchedJobs } from '../src/jobs.js';

const A = '6b09348789bee459aeaf4642';
const B = '6b0b3423dc0302fa30fec383';
const C = '6b0b3423dc0302fa30fec384';

test('jobs are found in create_job, get_job and listing results; listings keep only active ones', () => {
  const created = JSON.stringify({ created: A, job: { robot: 'pupper', job_type: 'TRAIN', status: 'NOT_STARTED', name: 'Pupper flat' } });
  assert.deepEqual(jobsInResult('create_job', created).map((j) => [j.id, j.status, j.robot]), [[A, 'NOT_STARTED', 'pupper']]);

  const got = JSON.stringify({ _id: B, job_type: 'EVAL', status: 'IN_PROGRESS', percent_complete: 41.26 });
  assert.deepEqual(jobsInResult('get_job', got).map((j) => [j.id, j.percent, j.robot]), [[B, 41.3, 'roboracer']]);

  const listed = JSON.stringify({ jobs: [{ _id: A, job_type: 'TRAIN', status: 'DONE' }, { _id: C, job_type: 'TRAIN', status: 'IN_PROGRESS' }] });
  assert.deepEqual(jobsInResult('list_jobs', listed).map((j) => j.id), [C]);
  assert.deepEqual(jobsInResult('get_job', 'not json'), []);
  assert.deepEqual(jobsInResult('get_model', JSON.stringify({ _id: A, avg_return: 3 })), []);
});

test('changes since the model last looked become job_updates lines, then settle', async () => {
  const session = {};
  noteJobs(session, 'get_job', JSON.stringify({ _id: A, name: 'Pupper flat', robot: 'pupper', job_type: 'TRAIN', status: 'IN_PROGRESS', percent_complete: 55.8 }));
  noteJobs(session, 'create_job', JSON.stringify({ created: B, job: { name: 'Gate eval', robot: 'qmini', job_type: 'EVAL', status: 'NOT_STARTED' } }));
  noteContext(session, { page: `/app/runs/${C}?tab=media` });
  assert.deepEqual(watchedJobs(session).map((j) => j.id).sort(), [A, B, C].sort());

  const runs = {
    [A]: { name: 'Pupper flat', robot: 'pupper', job_type: 'TRAIN', status: 'DONE', percent_complete: 100, ended_at: '2026-11-27T10:59:17Z' },
    [B]: { name: 'Gate eval', robot: 'qmini', job_type: 'EVAL', status: 'FAILED', error: 'Traceback\nValueError: no checkpoint' },
    [C]: { name: 'Qmini walk', robot: 'qmini', job_type: 'TRAIN', status: 'IN_PROGRESS', percent_complete: 12 },
  };
  let reads = 0;
  const read = async (id) => (reads++, runs[id]);
  const lines = await jobUpdates(session, read);
  assert.equal(lines.length, 3);
  assert.match(lines.find((l) => l.includes(A)), /IN_PROGRESS 55\.8% -> DONE \(ended 2026-11-27T10:59:17Z\)/);
  assert.match(lines.find((l) => l.includes(B)), /NOT_STARTED -> FAILED: ValueError: no checkpoint/);
  assert.match(lines.find((l) => l.includes(C)), /on the user's page, IN_PROGRESS 12%/);
  assert.match(updatesBlock(lines).text, /^<job_updates>\n[\s\S]*<\/job_updates>$/);

  // Nothing new: no lines, and the finished jobs the model has now seen are no longer read.
  reads = 0;
  assert.deepEqual(await jobUpdates(session, read), []);
  assert.equal(reads, 1);
  assert.deepEqual(Object.keys(session.jobs), [C]);
  assert.equal(updatesBlock([]), null);

  // Progress on a running job counts; a deleted job is reported once and dropped.
  runs[C] = { ...runs[C], percent_complete: 40 };
  assert.match((await jobUpdates(session, read))[0], /IN_PROGRESS 12% -> IN_PROGRESS 40%/);
  delete runs[C];
  assert.match((await jobUpdates(session, async (id) => runs[id] ?? null))[0], /now deleted/);
  assert.deepEqual(session.jobs, {});
});

test('a run the dashboard can\'t read now is left for the next turn', async () => {
  const session = {};
  noteJobs(session, 'get_job', JSON.stringify({ _id: A, job_type: 'TRAIN', status: 'IN_PROGRESS', percent_complete: 10 }));
  assert.deepEqual(await jobUpdates(session, async () => { throw new Error('timeout'); }), []);
  assert.equal(session.jobs[A].seen.percent, 10);
});
