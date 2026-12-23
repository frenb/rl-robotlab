// Phase 1 auth boundary. Off unless AUTH_ENABLED is set, so the current
// Compose lab keeps working. When on: OIDC login with an MFA check, a
// signed session cookie, CSRF on cookie-authenticated writes, and god vs
// user on the human API. Trainer callbacks stay open; they are not the
// dashboard.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as express from 'express';

export type Role = 'god' | 'user';

export interface LabIdentity {
  role: Role;
  sub: string;
  email: string;
  csrf: string;
  exp: number;
}

export interface AuthConfig {
  enabled: boolean;
  secret: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  serviceToken: string;
  godEmails: string[];
  cookieSecure: boolean;
  devPassword: string;
  devMfaCode: string;
  githubClientId: string;
  githubClientSecret: string;
  githubRedirectUri: string;
  godGithub: string[];
  publicUrl: string;
}

const SESSION_COOKIE = 'lab_session';
const CSRF_COOKIE = 'lab_csrf';
const STATE_COOKIE = 'lab_oidc';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MFA_AMR = ['mfa', 'otp', 'hwk', 'sms', 'pop', 'swk'];
const GITHUB_FILE = path.join(__dirname, '..', '.github-oauth.json');

function githubFromFile(): { clientId: string; clientSecret: string } {
  try {
    const parsed = JSON.parse(fs.readFileSync(GITHUB_FILE, 'utf8'));
    return { clientId: String(parsed.clientId || ''), clientSecret: String(parsed.clientSecret || '') };
  } catch (e) {
    return { clientId: '', clientSecret: '' };
  }
}

export function saveGithubOAuth(clientId: string, clientSecret: string): void {
  fs.writeFileSync(GITHUB_FILE, JSON.stringify({ clientId: clientId, clientSecret: clientSecret }), { encoding: 'utf8' });
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const flag = String(env.AUTH_ENABLED || '').toLowerCase();
  const stored = githubFromFile();
  return {
    enabled: flag === '1' || flag === 'true' || flag === 'yes' || flag === 'on',
    secret: String(env.AUTH_SESSION_SECRET || ''),
    issuer: String(env.AUTH_OIDC_ISSUER || '').replace(/\/$/, ''),
    clientId: String(env.AUTH_OIDC_CLIENT_ID || ''),
    clientSecret: String(env.AUTH_OIDC_CLIENT_SECRET || ''),
    redirectUri: String(env.AUTH_OIDC_REDIRECT_URI || ''),
    serviceToken: String(env.AUTH_SERVICE_TOKEN || ''),
    godEmails: String(env.AUTH_GOD_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    cookieSecure: String(env.AUTH_COOKIE_SECURE || '') === '1',
    devPassword: String(env.AUTH_DEV_PASSWORD || ''),
    devMfaCode: String(env.AUTH_DEV_MFA_CODE || ''),
    githubClientId: String(env.AUTH_GITHUB_CLIENT_ID || stored.clientId),
    githubClientSecret: String(env.AUTH_GITHUB_CLIENT_SECRET || stored.clientSecret),
    githubRedirectUri: String(env.AUTH_GITHUB_REDIRECT_URI || ''),
    godGithub: String(env.AUTH_GOD_GITHUB || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    publicUrl: String(env.DASHBOARD_PUBLIC_URL || '').replace(/\/$/, ''),
  };
}

/** A GitHub OAuth client secret is the long value from Generate a new client secret, not the client id. */
export function githubCredentialError(clientId: string, clientSecret: string): string {
  const id = String(clientId || '').trim();
  const secret = String(clientSecret || '').trim();
  if (!id || !secret) return 'GitHub client id and secret are required';
  if (id === secret || secret.length < 40) {
    return 'That value is the client id, not the client secret. On the GitHub app page, click Generate a new client secret and paste the long value GitHub shows once.';
  }
  return '';
}

/** GitHub is the first sign-in provider once an OAuth app id and a real client secret exist. */
export function githubConfigured(cfg: AuthConfig): boolean {
  return Boolean(cfg.githubClientId && cfg.githubClientSecret && cfg.secret && !githubCredentialError(cfg.githubClientId, cfg.githubClientSecret));
}

/** Real issuer login. Until this is set, the login page is the local test form. */
export function oidcConfigured(cfg: AuthConfig): boolean {
  return Boolean(cfg.issuer && cfg.clientId && cfg.clientSecret && cfg.redirectUri && cfg.secret);
}

function secretEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** Local sign-in for testing. Password is AUTH_DEV_PASSWORD. The second factor is any non-empty code, or AUTH_DEV_MFA_CODE when that is set. Role god or user is chosen on the form. */
export function devLoginIdentity(body: any, cfg: AuthConfig, now: number = Date.now()): LabIdentity {
  if (!cfg.secret) throw new Error('AUTH_SESSION_SECRET is not set');
  const password = String((body && body.password) || '');
  if (!cfg.devPassword || !secretEqual(password, cfg.devPassword)) throw new Error('password rejected');
  const code = String((body && body.code) || '').trim();
  if (!code) throw new Error('second factor is required');
  if (cfg.devMfaCode && !secretEqual(code, cfg.devMfaCode)) throw new Error('second factor rejected');
  const email = String((body && body.email) || '').trim();
  if (!email || email.indexOf('@') < 0) throw new Error('email is required');
  const role = String((body && body.role) || '') === 'god' ? 'god' : 'user';
  return identityFromClaims({ email: email, sub: 'dev:' + email.toLowerCase(), role: role }, cfg, now);
}

export function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlJson(value: object): string {
  return b64url(Buffer.from(JSON.stringify(value), 'utf8'));
}

function fromB64url(s: string): Buffer {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export function signToken(payload: object, secret: string): string {
  const body = b64urlJson(payload);
  const mac = crypto.createHmac('sha256', secret).update(body).digest();
  return body + '.' + b64url(mac);
}

export function verifyToken(token: string, secret: string, now: number = Date.now()): any {
  if (!secret || !token || token.indexOf('.') < 0) return null;
  const dot = token.indexOf('.');
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expect = crypto.createHmac('sha256', secret).update(body).digest();
  const got = fromB64url(mac);
  if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) return null;
  let payload: any;
  try {
    payload = JSON.parse(fromB64url(body).toString('utf8'));
  } catch (e) {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number' || payload.exp < now) return null;
  return payload;
}

export function roleFromClaims(claims: any, godEmails: string[]): Role {
  const email = String((claims && claims.email) || '').toLowerCase();
  if (email && godEmails.indexOf(email) >= 0) return 'god';
  const direct = String((claims && (claims.lab_role || claims.role)) || '').toLowerCase();
  if (direct === 'god' || direct === 'admin') return 'god';
  const roles = claims && claims.roles;
  if (Array.isArray(roles)) {
    for (let i = 0; i < roles.length; i++) {
      const r = String(roles[i]).toLowerCase();
      if (r === 'god' || r === 'admin') return 'god';
    }
  }
  return 'user';
}

export function mfaSatisfied(claims: any): boolean {
  if (!claims) return false;
  const amr = claims.amr;
  if (Array.isArray(amr)) {
    for (let i = 0; i < amr.length; i++) {
      if (MFA_AMR.indexOf(String(amr[i]).toLowerCase()) >= 0) return true;
    }
  }
  const acr = String(claims.acr || '').toLowerCase();
  if (acr.indexOf('mfa') >= 0 || acr.indexOf('multi') >= 0) return true;
  const firebase = claims.firebase;
  if (firebase && firebase.sign_in_second_factor) return true;
  return false;
}

export function identityFromClaims(claims: any, cfg: AuthConfig, now: number = Date.now()): LabIdentity {
  const csrf = b64url(crypto.randomBytes(18));
  return {
    role: roleFromClaims(claims, cfg.godEmails),
    sub: String(claims.sub || ''),
    email: String(claims.email || ''),
    csrf,
    exp: now + TOKEN_TTL_MS,
  };
}

/** Worker and supervisor calls. Not the human dashboard. */
export function isWorkerPath(path: string): boolean {
  return path === '/update_job_status'
    || path === '/add_job'
    || path === '/set_desired_gym'
    || path === '/get_desired_gym';
}

/** Runner calls: they carry a runner token, which api/runners.ts checks. */
export function isRunnerPath(path: string): boolean {
  return path === '/api/v1/runners/heartbeat'
    || path === '/api/v1/runners/claim'
    || /^\/api\/v1\/runners\/tasks\/[^/]+\/result$/.test(path);
}

export function isPublic(method: string, path: string): boolean {
  if (path === '/api/v1/session' && method === 'GET') return true;
  if (path === '/api/v1/auth/login' && (method === 'GET' || method === 'POST')) return true;
  if (path === '/api/v1/auth/github/setup' && (method === 'GET' || method === 'POST')) return true;
  if (path === '/api/v1/auth/callback' && method === 'GET') return true;
  if (path === '/api/v1/auth/logout' && method === 'POST') return true;
  return false;
}

function needsHuman(method: string, path: string): boolean {
  if (isWorkerPath(path) || isRunnerPath(path)) return false;
  if (path.indexOf('/api/v1/') === 0) return true;
  if (path === '/set_queue_state') return true;
  return false;
}

function unsafe(method: string): boolean {
  const m = String(method || '').toUpperCase();
  return m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS';
}

function isGodOnly(method: string, path: string): boolean {
  if (path === '/api/v1/queue' && unsafe(method)) return true;
  if (path === '/set_queue_state' && unsafe(method)) return true;
  // Runner tasks act on the desktop the runner sits on.
  if ((path.indexOf('/api/v1/runners') === 0 || path.indexOf('/api/v1/runner-tasks') === 0) && unsafe(method)) return true;
  return false;
}

export interface AuthDecision {
  status: number;
  error?: string;
  lab?: LabIdentity;
}

function cookieValue(header: string | undefined, name: string): string {
  const parts = String(header || '').split(';');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (p.indexOf(name + '=') === 0) return decodeURIComponent(p.slice(name.length + 1));
  }
  return '';
}

function readLab(headers: any, cfg: AuthConfig, now: number): LabIdentity | null {
  if (!cfg.secret) return null;
  const payload = verifyToken(cookieValue(headers && headers.cookie, SESSION_COOKIE), cfg.secret, now);
  if (!payload || (payload.role !== 'god' && payload.role !== 'user')) return null;
  return {
    role: payload.role,
    sub: String(payload.sub || ''),
    email: String(payload.email || ''),
    csrf: String(payload.csrf || ''),
    exp: payload.exp,
  };
}

export function authorize(method: string, path: string, headers: any, cfg: AuthConfig, now: number = Date.now()): AuthDecision {
  if (!cfg.enabled) return { status: 200 };
  if (isPublic(method, path) || !needsHuman(method, path)) {
    return { status: 200, lab: readLab(headers, cfg, now) || undefined };
  }
  const authz = String((headers && (headers.authorization || headers.Authorization)) || '');
  if (cfg.serviceToken && authz === 'Bearer ' + cfg.serviceToken) {
    return { status: 200, lab: { role: 'god', sub: 'service', email: '', csrf: '', exp: now + TOKEN_TTL_MS } };
  }
  if (!cfg.secret) return { status: 503, error: 'AUTH_SESSION_SECRET is not set' };
  const lab = readLab(headers, cfg, now);
  if (!lab) return { status: 401, error: 'sign in required' };
  if (unsafe(method)) {
    const sent = String((headers && (headers['x-csrf-token'] || headers['X-CSRF-Token'])) || '');
    if (!lab.csrf || sent !== lab.csrf) return { status: 403, error: 'csrf token missing' };
  }
  if (lab.role !== 'god' && isGodOnly(method, path)) {
    return { status: 403, error: 'god role required' };
  }
  return { status: 200, lab };
}

function setCookie(res: express.Response, name: string, value: string, cfg: AuthConfig, httpOnly: boolean, maxAgeSec: number) {
  const bits = [
    name + '=' + encodeURIComponent(value),
    'Path=/',
    'SameSite=Lax',
    'Max-Age=' + maxAgeSec,
  ];
  if (httpOnly) bits.push('HttpOnly');
  if (cfg.cookieSecure) bits.push('Secure');
  const prev = res.getHeader('Set-Cookie');
  const next = bits.join('; ');
  if (!prev) res.setHeader('Set-Cookie', next);
  else if (Array.isArray(prev)) res.setHeader('Set-Cookie', prev.concat(next));
  else res.setHeader('Set-Cookie', [String(prev), next]);
}

function clearCookie(res: express.Response, name: string) {
  const prev = res.getHeader('Set-Cookie');
  const next = name + '=; Path=/; Max-Age=0';
  if (!prev) res.setHeader('Set-Cookie', next);
  else if (Array.isArray(prev)) res.setHeader('Set-Cookie', prev.concat(next));
  else res.setHeader('Set-Cookie', [String(prev), next]);
}

let discoveryCache: { issuer: string; at: number; doc: any } | null = null;

export async function discover(issuer: string): Promise<any> {
  if (discoveryCache && discoveryCache.issuer === issuer && Date.now() - discoveryCache.at < 3600000) {
    return discoveryCache.doc;
  }
  const res = await (global as any).fetch(issuer + '/.well-known/openid-configuration');
  if (!res.ok) throw new Error('OIDC discovery failed: ' + res.status);
  const doc = await res.json();
  discoveryCache = { issuer, at: Date.now(), doc };
  return doc;
}

function query(params: { [k: string]: string }): string {
  const parts: string[] = [];
  const keys = Object.keys(params);
  for (let i = 0; i < keys.length; i++) {
    parts.push(encodeURIComponent(keys[i]) + '=' + encodeURIComponent(params[keys[i]]));
  }
  return parts.join('&');
}

export function authorizationUrl(doc: any, cfg: AuthConfig, state: string, nonce: string): string {
  const joiner = String(doc.authorization_endpoint).indexOf('?') >= 0 ? '&' : '?';
  return doc.authorization_endpoint + joiner + query({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    acr_values: 'urn:mace:incommon:iap:silver',
  });
}

export async function exchangeCode(doc: any, cfg: AuthConfig, code: string): Promise<any> {
  const body = query({
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
  });
  const res = await (global as any).fetch(doc.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error('OIDC token exchange failed: ' + res.status);
  return res.json();
}

export function githubRedirectUri(cfg: AuthConfig, hostHeader: string): string {
  if (cfg.githubRedirectUri) return cfg.githubRedirectUri;
  const host = String(hostHeader || '').split(',')[0].trim();
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) return 'http://' + host + '/api/v1/auth/callback';
  if (cfg.publicUrl) return cfg.publicUrl + '/api/v1/auth/callback';
  return 'http://localhost/api/v1/auth/callback';
}

export function githubCallbackUrls(cfg: AuthConfig, hostHeader: string): string[] {
  const urls = [
    githubRedirectUri(cfg, 'localhost'),
    githubRedirectUri(cfg, hostHeader),
    cfg.publicUrl ? cfg.publicUrl + '/api/v1/auth/callback' : '',
  ];
  const out: string[] = [];
  for (let i = 0; i < urls.length; i++) {
    if (urls[i] && out.indexOf(urls[i]) < 0) out.push(urls[i]);
  }
  return out;
}

export function githubAuthorizeUrl(cfg: AuthConfig, redirectUri: string, state: string): string {
  return 'https://github.com/login/oauth/authorize?' + query({
    client_id: cfg.githubClientId,
    redirect_uri: redirectUri,
    scope: 'read:user user:email',
    state: state,
    allow_signup: 'false',
  });
}

export function githubEmail(user: any, emails: any): string {
  if (user && user.email && String(user.email).indexOf('@') > 0) return String(user.email);
  const list = Array.isArray(emails) ? emails : [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].primary && list[i].verified && list[i].email) return String(list[i].email);
  }
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].verified && list[i].email) return String(list[i].email);
  }
  const login = String((user && user.login) || '');
  if (login) return login + '@users.noreply.github.com';
  return '';
}

/** GitHub's token has no MFA claim. two_factor_authentication on the private user is the check, and a missing flag is a rejection. */
export function githubIdentity(user: any, emails: any, cfg: AuthConfig, now: number = Date.now()): LabIdentity {
  if (!user || user.two_factor_authentication !== true) throw new Error('GitHub multi-factor authentication is required');
  const email = githubEmail(user, emails);
  if (!email) throw new Error('GitHub did not return an email');
  const login = String(user.login || '').toLowerCase();
  const god = login && cfg.godGithub.indexOf(login) >= 0;
  return identityFromClaims({
    email: email,
    sub: 'github:' + String(user.id || login),
    role: god ? 'god' : '',
  }, cfg, now);
}

async function githubFetch(url: string, token: string): Promise<any> {
  const res = await (global as any).fetch(url, {
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/vnd.github+json',
      'user-agent': 'robot-lab',
      'x-github-api-version': '2026-03-10',
    },
  });
  if (!res.ok) throw new Error('GitHub user lookup failed: ' + res.status);
  return res.json();
}

export async function exchangeGithubCode(cfg: AuthConfig, code: string, redirectUri: string): Promise<string> {
  const res = await (global as any).fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': 'robot-lab',
    },
    body: query({
      client_id: cfg.githubClientId,
      client_secret: cfg.githubClientSecret,
      code: code,
      redirect_uri: redirectUri,
    }),
  });
  const json = await res.json();
  if (!res.ok || !json || !json.access_token) {
    throw new Error('GitHub rejected the sign-in' + (json && json.error_description ? ': ' + json.error_description : ''));
  }
  return String(json.access_token);
}

export function verifyIdToken(idToken: string, jwks: any, cfg: AuthConfig, nonce: string, now: number = Date.now()): any {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('id_token is not a JWT');
  const header = JSON.parse(fromB64url(parts[0]).toString('utf8'));
  const claims = JSON.parse(fromB64url(parts[1]).toString('utf8'));
  if (header.alg !== 'RS256') throw new Error('id_token alg must be RS256');
  const keys = (jwks && jwks.keys) || [];
  let jwk: any = null;
  for (let i = 0; i < keys.length; i++) {
    if (!header.kid || keys[i].kid === header.kid) { jwk = keys[i]; break; }
  }
  if (!jwk) throw new Error('id_token signing key not found');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, fromB64url(parts[2]));
  if (!ok) throw new Error('id_token signature rejected');
  const iss = String(cfg.issuer);
  if (claims.iss !== iss && claims.iss !== iss + '/') throw new Error('id_token issuer rejected');
  const aud = claims.aud;
  const audOk = aud === cfg.clientId || (Array.isArray(aud) && aud.indexOf(cfg.clientId) >= 0);
  if (!audOk) throw new Error('id_token audience rejected');
  if (typeof claims.exp !== 'number' || claims.exp * 1000 < now) throw new Error('id_token expired');
  if (nonce && claims.nonce !== nonce) throw new Error('id_token nonce rejected');
  if (!mfaSatisfied(claims)) throw new Error('MFA required');
  return claims;
}

function sessionBody(cfg: AuthConfig, lab: LabIdentity | null) {
  if (!cfg.enabled) {
    return { enabled: false, authenticated: true, role: 'god' as Role, email: '', agent_token: '' };
  }
  if (!lab) return { enabled: true, authenticated: false, role: null, email: '', agent_token: '' };
  return {
    enabled: true,
    authenticated: true,
    role: lab.role,
    email: lab.email,
    agent_token: cfg.secret ? signToken(lab, cfg.secret) : '',
  };
}

function htmlEscape(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function pageShell(title: string, body: string): string {
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + htmlEscape(title) + '</title>'
    + '<style>body{font-family:system-ui,sans-serif;background:Canvas;color:CanvasText;display:grid;min-height:100vh;place-items:center;margin:0}'
    + 'main{width:min(28rem,100%);display:grid;gap:.75rem;padding:1.5rem}label{display:grid;gap:.25rem;font-size:.85rem}'
    + 'input,select,button{font:inherit;padding:.45rem .6rem}button,a.btn{cursor:pointer}a.btn{display:inline-flex;justify-content:center;text-decoration:none;border:1px solid ButtonBorder;color:CanvasText}'
    + '.err{color:#b91c1c;margin:0}code{font-size:.85em}</style></head><body><main>' + body + '</main></body></html>';
}

export function githubSetupPage(error: string, callbacks: string[], clientId: string = ''): string {
  const notice = error ? '<p class="err">' + htmlEscape(error) + '</p>' : '';
  const urls = (callbacks || []).map((u) => '<li><code>' + htmlEscape(u) + '</code></li>').join('');
  return pageShell('Sign in with GitHub',
    '<h1>Sign in with GitHub</h1>'
    + '<p>GitHub is the sign-in provider. The GitHub account must have two-factor authentication turned on.</p>'
    + '<p>Create an OAuth app in <a href="https://github.com/settings/developers">GitHub developer settings</a>. Set the authorization callback URL to one of:</p><ul>' + urls + '</ul>'
    + '<p>Client id is the short value on that page. Client secret is the long value from <strong>Generate a new client secret</strong>. GitHub shows the secret only once.</p>'
    + notice
    + '<form method="post" action="/api/v1/auth/github/setup">'
    + '<label>Client id<input name="client_id" value="' + htmlEscape(clientId) + '" autocomplete="off" required></label>'
    + '<label>Client secret<input name="client_secret" type="password" autocomplete="off" required></label>'
    + '<label>Lab password<input name="password" type="password" autocomplete="current-password" required></label>'
    + '<button type="submit">Save and continue</button></form>'
    + '<p><a href="/api/v1/auth/login?provider=local">Use the local form instead</a></p>');
}

export function authErrorPage(message: string): string {
  return pageShell('Sign in', '<h1>Sign in</h1><p class="err">' + htmlEscape(message) + '</p><p><a href="/api/v1/auth/login">Try again</a></p><p><a href="/api/v1/auth/github/setup">Enter the GitHub client secret again</a></p>');
}

export function devLoginPage(error: string): string {
  const notice = error ? '<p class="err">' + htmlEscape(error) + '</p>' : '';
  return '<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title>'
    + '<style>body{font-family:system-ui,sans-serif;background:Canvas;color:CanvasText;display:grid;min-height:100vh;place-items:center;margin:0}'
    + 'form{width:min(24rem,100%);display:grid;gap:.75rem;padding:1.5rem}label{display:grid;gap:.25rem;font-size:.85rem}'
    + 'input,select,button{font:inherit;padding:.45rem .6rem}button{cursor:pointer}.err{color:#b91c1c;margin:0}</style></head><body>'
    + '<form method="post" action="/api/v1/auth/login"><h1>Sign in</h1>'
    + '<p>Local sign-in for testing. <a href="/api/v1/auth/login">GitHub multi-factor</a> is the sign-in provider.</p>' + notice
    + '<label>Email<input name="email" type="email" autocomplete="username" required></label>'
    + '<label>Password<input name="password" type="password" autocomplete="current-password" required></label>'
    + '<label>Second factor<input name="code" autocomplete="one-time-code" required></label>'
    + '<label>Role<select name="role"><option value="god" selected>God</option><option value="user">User</option></select></label>'
    + '<button type="submit">Sign in</button></form></body></html>';
}

export function mountAuth(app: express.Application) {
  app.use((req, res, next) => {
    const cfg = loadAuthConfig();
    const decision = authorize(req.method, req.path, req.headers, cfg);
    if (decision.status !== 200) {
      res.status(decision.status).json({ error: decision.error });
      return;
    }
    (req as any).lab = decision.lab || null;
    if (decision.lab && decision.lab.csrf) setCookie(res, CSRF_COOKIE, decision.lab.csrf, cfg, false, 12 * 60 * 60);
    next();
  });

  app.get('/api/v1/session', (req, res) => {
    const cfg = loadAuthConfig();
    const lab = (req as any).lab as LabIdentity | null;
    if (!cfg.enabled) {
      res.json(sessionBody(cfg, null));
      return;
    }
    if (lab && lab.csrf) setCookie(res, CSRF_COOKIE, lab.csrf, cfg, false, 12 * 60 * 60);
    res.json(sessionBody(cfg, lab && lab.sub ? lab : null));
  });

  app.get('/api/v1/auth/login', async (req, res) => {
    const cfg = loadAuthConfig();
    if (!cfg.enabled) {
      res.status(404).json({ error: 'auth is off' });
      return;
    }
    const provider = String(req.query.provider || '');
    if (!cfg.secret) {
      res.status(503).json({ error: 'AUTH_SESSION_SECRET is not set' });
      return;
    }
    if (provider === 'local' || (!githubConfigured(cfg) && !oidcConfigured(cfg))) {
      const saved = cfg.githubClientId && cfg.githubClientSecret ? githubCredentialError(cfg.githubClientId, cfg.githubClientSecret) : '';
      res.type('html').send(provider === 'local' ? devLoginPage('') : githubSetupPage(saved, githubCallbackUrls(cfg, String(req.headers.host || '')), cfg.githubClientId));
      return;
    }
    if (githubConfigured(cfg) && provider !== 'oidc') {
      const redirect = githubRedirectUri(cfg, String(req.headers.host || ''));
      const state = b64url(crypto.randomBytes(18));
      setCookie(res, STATE_COOKIE, signToken({
        state: state, nonce: '', exp: Date.now() + 10 * 60 * 1000, provider: 'github', redirect: redirect,
        role: 'user', sub: '', email: '', csrf: '',
      }, cfg.secret), cfg, true, 600);
      res.redirect(githubAuthorizeUrl(cfg, redirect, state));
      return;
    }
    try {
      const doc = await discover(cfg.issuer);
      const state = b64url(crypto.randomBytes(18));
      const nonce = b64url(crypto.randomBytes(18));
      setCookie(res, STATE_COOKIE, signToken({ state, nonce, exp: Date.now() + 10 * 60 * 1000, role: 'user', sub: '', email: '', csrf: '' }, cfg.secret), cfg, true, 600);
      res.redirect(authorizationUrl(doc, cfg, state, nonce));
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  app.post('/api/v1/auth/login', (req, res) => {
    const cfg = loadAuthConfig();
    if (!cfg.enabled) {
      res.status(404).json({ error: 'auth is off' });
      return;
    }
    if (oidcConfigured(cfg)) {
      res.status(404).json({ error: 'local sign-in is off' });
      return;
    }
    try {
      const lab = devLoginIdentity(req.body, cfg);
      setCookie(res, SESSION_COOKIE, signToken(lab, cfg.secret), cfg, true, 12 * 60 * 60);
      setCookie(res, CSRF_COOKIE, lab.csrf, cfg, false, 12 * 60 * 60);
      res.redirect('/app');
    } catch (e) {
      res.status(401).type('html').send(devLoginPage((e as Error).message));
    }
  });

  app.get('/api/v1/auth/github/setup', (req, res) => {
    const cfg = loadAuthConfig();
    if (!cfg.enabled) {
      res.status(404).json({ error: 'auth is off' });
      return;
    }
    const saved = cfg.githubClientId && cfg.githubClientSecret ? githubCredentialError(cfg.githubClientId, cfg.githubClientSecret) : '';
    res.type('html').send(githubSetupPage(saved, githubCallbackUrls(cfg, String(req.headers.host || '')), cfg.githubClientId));
  });

  app.post('/api/v1/auth/github/setup', (req, res) => {
    const cfg = loadAuthConfig();
    if (!cfg.enabled) {
      res.status(404).json({ error: 'auth is off' });
      return;
    }
    const callbacks = githubCallbackUrls(cfg, String(req.headers.host || ''));
    const password = String((req.body && req.body.password) || '');
    if (!cfg.devPassword || !secretEqual(password, cfg.devPassword)) {
      res.status(401).type('html').send(githubSetupPage('password rejected', callbacks));
      return;
    }
    const clientId = String((req.body && req.body.client_id) || '').trim();
    const clientSecret = String((req.body && req.body.client_secret) || '').trim();
    const credentialError = githubCredentialError(clientId, clientSecret);
    if (!/^[A-Za-z0-9._-]{10,100}$/.test(clientId) || clientSecret.length > 200 || credentialError) {
      res.status(400).type('html').send(githubSetupPage(credentialError || 'GitHub client id and secret are required', callbacks, clientId));
      return;
    }
    saveGithubOAuth(clientId, clientSecret);
    res.redirect('/api/v1/auth/login');
  });

  app.get('/api/v1/auth/callback', async (req, res) => {
    const cfg = loadAuthConfig();
    if (!cfg.enabled || !cfg.secret) {
      res.status(404).json({ error: 'auth is off' });
      return;
    }
    try {
      const packed = verifyToken(cookieValue(req.headers.cookie, STATE_COOKIE), cfg.secret);
      if (!packed || packed.state !== req.query.state) {
        res.status(400).type('html').send(authErrorPage('Sign-in state rejected'));
        return;
      }
      if (req.query.error) {
        res.status(401).type('html').send(authErrorPage('GitHub did not complete sign-in'));
        return;
      }
      if (packed.provider === 'github') {
        const token = await exchangeGithubCode(cfg, String(req.query.code || ''), String(packed.redirect || ''));
        const user = await githubFetch('https://api.github.com/user', token);
        const emails = user && user.email ? [] : await githubFetch('https://api.github.com/user/emails', token);
        const lab = githubIdentity(user, emails, cfg);
        setCookie(res, SESSION_COOKIE, signToken(lab, cfg.secret), cfg, true, 12 * 60 * 60);
        setCookie(res, CSRF_COOKIE, lab.csrf, cfg, false, 12 * 60 * 60);
        clearCookie(res, STATE_COOKIE);
        res.redirect('/app');
        return;
      }
      const doc = await discover(cfg.issuer);
      const tokens = await exchangeCode(doc, cfg, String(req.query.code || ''));
      const jwksRes = await (global as any).fetch(doc.jwks_uri);
      const jwks = await jwksRes.json();
      const claims = verifyIdToken(tokens.id_token, jwks, cfg, packed.nonce);
      const lab = identityFromClaims(claims, cfg);
      setCookie(res, SESSION_COOKIE, signToken(lab, cfg.secret), cfg, true, 12 * 60 * 60);
      setCookie(res, CSRF_COOKIE, lab.csrf, cfg, false, 12 * 60 * 60);
      clearCookie(res, STATE_COOKIE);
      res.redirect('/app');
    } catch (e) {
      res.status(401).type('html').send(authErrorPage((e as Error).message));
    }
  });
}