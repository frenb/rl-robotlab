/**
 * The review card for auto-run work: each file's contents before an auto-run edit first touched it,
 * what else auto-run changed, and SMART-E's own account of the change. The card shows once a turn
 * finishes; Accept all keeps everything, Reject all puts the files back. Undecided work carries
 * into the next turn, so one card covers a feature however many turns it took.
 */
import fs from 'node:fs';
import { repoPath, unifiedDiff } from './workspace.js';

export const REVIEW_TAG = 'review_decision';
/** Originals kept per chat; a file past this is changed but can't be put back. */
const SNAPSHOT_BYTES = 8_000_000;
const ACTION_INPUT_CHARS = 160;

export const REPORT_TOOL = {
  name: 'report_changes',
  description: 'With auto-run on, after you finish a feature or change that edited files (tests and builds passing, '
    + 'failures fixed), call this once, last, to fill the review card the user sees: what you built or changed, why, '
    + 'and one line per file. The user then accepts or rejects all of it, and rejecting puts the files back. '
    + 'Skip it for answers that changed no files.',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'The feature or change, in a few words' },
      purpose: { type: 'string', description: 'What it is for: the problem it solves or what the user asked for' },
      changes: {
        type: 'array',
        items: {
          type: 'object',
          properties: { path: { type: 'string' }, what: { type: 'string', description: 'What changed in this file' } },
          required: ['path', 'what'],
        },
      },
    },
    required: ['title', 'purpose', 'changes'],
  },
  annotations: { readOnlyHint: true },
};

function open(session) {
  session.review ||= { files: {}, actions: [], reports: [], ready: false };
  return session.review;
}

const read = (abs) => (fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null);

/** Keep `p`'s current contents the first time an auto-run edit is about to change it. */
export function noteFile(session, p) {
  const review = open(session);
  const { abs, rel } = repoPath(p);
  if (rel in review.files) return;
  const used = Object.values(review.files).reduce((n, f) => n + (f.before?.length ?? 0), 0);
  const before = read(abs);
  review.files[rel] = before != null && used + before.length > SNAPSHOT_BYTES ? { kept: false } : { kept: true, before };
}

/** Something auto-run changed that isn't a file (a queued job, a restart): listed on the card as not undone. */
export function noteAction(session, name, input) {
  const args = JSON.stringify(input ?? {});
  open(session).actions.push({ name, input: args.length > ACTION_INPUT_CHARS ? `${args.slice(0, ACTION_INPUT_CHARS)}…` : args });
}

export function noteReport(session, input = {}) {
  const changes = (Array.isArray(input.changes) ? input.changes : [])
    .filter((c) => c && typeof c.path === 'string' && typeof c.what === 'string')
    .map((c) => ({ path: c.path.replace(/\\/g, '/').replace(/^\.\//, ''), what: c.what }));
  open(session).reports.push({ title: String(input.title ?? '').trim(), purpose: String(input.purpose ?? '').trim(), changes });
}

/** Hide the card while a turn works on it. */
export function holdReview(session) {
  if (session.review) session.review.ready = false;
}

/** At the end of a turn: show the card if auto-run changed files, unless the turn only paused at its step limit. */
export function settleReview(session, stopReason) {
  const review = session.review;
  if (!review) return;
  if (!Object.keys(review.files).length) {
    delete session.review;
    return;
  }
  review.ready = stopReason !== 'max_steps';
}

/** The card as the panel shows it, with each file's diff from its original to now; null when there's nothing to review. */
export function reviewView(session) {
  const review = session.review;
  if (!review?.ready) return null;
  const notes = new Map(review.reports.flatMap((r) => r.changes.map((c) => [c.path, c.what])));
  const files = [];
  for (const [rel, f] of Object.entries(review.files)) {
    let now;
    try {
      now = read(repoPath(rel).abs);
    } catch {
      now = null;
    }
    if (f.kept && now === f.before) continue;
    const kind = !f.kept ? 'edit' : f.before == null ? 'create' : now == null ? 'delete' : 'edit';
    const diff = f.kept ? unifiedDiff(rel, f.before, now) : { diff: '', added: 0, removed: 0 };
    files.push({ path: rel, kind, ...diff, restorable: f.kept, ...(notes.has(rel) ? { what: notes.get(rel) } : {}) });
  }
  if (!files.length && !review.actions.length) return null;
  return { reports: review.reports.filter((r) => r.title || r.purpose), files, actions: review.actions };
}

/** Accept (keep everything) or reject (put every file back). Returns what happened, and leaves a note for the model. */
export function decideReview(session, accept) {
  const review = session.review;
  if (!review) throw Object.assign(new Error('nothing to review'), { status: 404 });
  const restored = [];
  const failed = [];
  const files = Object.entries(review.files);
  if (!accept) {
    for (const [rel, f] of files) {
      if (!f.kept) {
        failed.push(`${rel} (too big to keep a copy of)`);
        continue;
      }
      try {
        const { abs } = repoPath(rel);
        if (f.before == null) fs.rmSync(abs, { force: true });
        else fs.writeFileSync(abs, f.before);
        restored.push(rel);
      } catch (e) {
        failed.push(`${rel} (${e.message})`);
      }
    }
  }
  const actions = review.actions.map((a) => a.name);
  session.reviewNote = accept
    ? `The user accepted the auto-run changes to ${files.map(([rel]) => rel).join(', ')}.`
    : [
      `The user rejected the auto-run changes. Files put back as they were: ${restored.join(', ') || 'none'}.`,
      failed.length ? `Could not put back: ${failed.join(', ')}.` : '',
      actions.length ? `Not undone (not file edits): ${actions.join(', ')}.` : '',
      'Treat the rejected work as gone; ask before redoing it.',
    ].filter(Boolean).join(' ');
  delete session.review;
  return { accepted: Boolean(accept), restored, failed, actions };
}

/** The decision note for the model's next turn, once. */
export function takeReviewNote(session) {
  const note = session.reviewNote;
  delete session.reviewNote;
  return note ? { type: 'text', text: `<${REVIEW_TAG}>\n${note}\n</${REVIEW_TAG}>` } : null;
}
