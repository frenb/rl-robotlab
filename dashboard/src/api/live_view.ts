// Live 3D view of an mjlab run. The robot's worker runs mjlab_core/live_view.py
// (viser, on the manifest's live_view_port) while a run page keeps asking for it:
// the page renews requested_at, the worker reports showing/status/checkpoint/error.
import * as express from 'express';
import { HttpError, idFilter, iso, route } from './http';
import { Context, Robot } from './runs';

const COLLECTION = 'live_views';

export function liveViewPort(robot: Robot | undefined): number | null {
  const port = Number(robot && robot.live_view_port);
  return robot && robot.supports && robot.supports.live_view && port > 0 ? port : null;
}

function view(robot: Robot, doc: any) {
  return {
    robot: robot.id,
    port: liveViewPort(robot),
    job_id: (doc && doc.job_id) || null,
    showing: (doc && doc.showing) || null,
    status: (doc && doc.status) || 'stopped',
    checkpoint: (doc && doc.checkpoint) || null,
    error: (doc && doc.error) || null,
    requested_at: iso(doc && doc.requested_at),
    updated_at: iso(doc && doc.updated_at),
  };
}

export function mountLiveView(api: express.Router, ctx: Context, db: () => any) {
  const coll = () => db().collection(COLLECTION);
  const robot = (id: string): Robot => {
    const r = ctx.robots().find((x) => x && x.id === id);
    if (!r) throw new HttpError(404, `no robot ${id}`);
    return r;
  };

  api.get('/live-view/:robot', route(async (req) => {
    const r = robot(String(req.params.robot));
    return view(r, await coll().findOne({ _id: r.id }));
  }));

  api.post('/live-view/:robot', express.json(), route(async (req) => {
    const r = robot(String(req.params.robot));
    if (!liveViewPort(r)) throw new HttpError(400, `${r.id} has no live view`);
    const jobId = String((req.body && req.body.job_id) || '');
    const job = jobId ? await db().collection('jobs').findOne(idFilter(jobId), { projection: { robot: 1 } }) : null;
    if (!job || job.robot !== r.id) throw new HttpError(404, `no ${r.id} run ${jobId}`);
    await coll().updateOne({ _id: r.id }, { $set: { job_id: String(job._id), requested_at: new Date() } }, { upsert: true });
    return view(r, await coll().findOne({ _id: r.id }));
  }));
}
