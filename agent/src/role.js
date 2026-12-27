// User vs god for the lab chat. Matches the dashboard session token
// (HMAC, dashboard/src/auth.ts). AUTH_ENABLED off means god, which is
// today's single-operator lab.
import crypto from 'node:crypto';

export const PRODUCTION_TOOLS = new Set(['edit_file', 'write_file', 'delete_file', 'run_command']);
export const GOD_TOOLS = new Set(['set_lab_auth']);

export function authRequired(env = process.env) {
  const flag = String(env.AUTH_ENABLED || '').toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes' || flag === 'on';
}

export function toolsForRole(tools, role, godMode = false) {
  return tools.filter((t) => {
    if (!godMode && GOD_TOOLS.has(t.name)) return false;
    if (role === 'user' && PRODUCTION_TOOLS.has(t.name)) return false;
    return true;
  });
}

export function roleNote(role) {
  if (role === 'user') {
    return 'Role: user. edit_file, write_file, delete_file and run_command are not available. Change the repo by opening a pull request with create_pull_request for a branch that already exists. Do not try the blocked tools.';
  }
  return 'Role: god. File edits and run_command are available; approval follows the mode note.';
}

function b64urlToBuf(s) {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export function verifyLabToken(token, secret, now = Date.now()) {
  if (!secret || !token || !token.includes('.')) return null;
  const dot = token.indexOf('.');
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expect = crypto.createHmac('sha256', secret).update(body).digest();
  const got = b64urlToBuf(mac);
  if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) return null;
  let payload;
  try {
    payload = JSON.parse(b64urlToBuf(body).toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number' || payload.exp < now) return null;
  if (payload.role !== 'god' && payload.role !== 'user') return null;
  return payload;
}

export function labTokenFromRequest(req) {
  const header = req?.headers?.['x-lab-token'];
  return Array.isArray(header) ? header[0] || '' : header || '';
}

/** God only with a valid god token while auth is on. Missing or bad tokens are user. Auth off is god. */
export function roleFromRequest(req, env = process.env, now = Date.now()) {
  if (!authRequired(env)) return 'god';
  const claims = verifyLabToken(labTokenFromRequest(req), env.AUTH_SESSION_SECRET || '', now);
  return claims?.role === 'god' ? 'god' : 'user';
}
