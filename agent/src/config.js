import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_DIR = path.resolve(AGENT_DIR, '..');

/** KEY=value lines from the repo's .env; the process environment wins. */
function readDotEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

const fileEnv = readDotEnv(path.join(REPO_DIR, '.env'));
const env = { ...fileEnv, ...process.env };
// Role checks read process.env on each request. Copy only AUTH_* from .env
// so a shell the bridge runs does not inherit the rest of that file.
for (const key of Object.keys(fileEnv)) {
  if (key.startsWith('AUTH_') && process.env[key] === undefined) process.env[key] = fileEnv[key];
}

/**
 * The dashboard's Mongo URL. Compose names the host `mongo`; the host bridge (on
 * Windows) reaches the same server on 127.0.0.1, where compose publishes it.
 */
function mongoUrl() {
  const url = env.MONGODB_URL || env.MONGO_URL
    || `mongodb://root:${encodeURIComponent(env.MONGO_ROOT_PASSWORD || 'example')}@mongo:27017/`;
  return process.platform === 'win32' ? url.replace(/@mongo:/, '@127.0.0.1:') : url;
}

export const config = {
  // 0.0.0.0 only in the agent container, whose port compose publishes on the host's 127.0.0.1.
  host: env.AGENT_HOST || '127.0.0.1',
  port: Number(env.AGENT_PORT || 8790),
  anthropicKey: env.ANTHROPIC_API_KEY || '',
  cursorKey: env.CURSOR_API_KEY || '',
  openaiKey: env.OPENAI_API_KEY || '',
  xaiKey: env.XAI_API_KEY || '',
  googleKey: env.GOOGLE_GEMINI_API_KEY || env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '',
  model: env.AGENT_MODEL || 'claude-opus-5-5',
  maxTokens: Number(env.AGENT_MAX_TOKENS || 8000),
  maxSteps: Number(env.AGENT_MAX_STEPS || 30),
  dashboardUrl: env.ROBORACER_DASHBOARD_URL || 'http://localhost',
  consoleEntry: path.join(REPO_DIR, 'mcp', 'console', 'src', 'index.js'),
  mcpFile: path.join(AGENT_DIR, 'mcp.json'),
  // Chats live in the lab's Mongo; .sessions holds only files from before that (imported once).
  sessionsDir: path.join(AGENT_DIR, '.sessions'),
  sessionStore: env.AGENT_SESSION_STORE === 'files' ? 'files' : 'mongo',
  mongoUrl: mongoUrl(),
  databaseName: env.DATABASE_NAME || 'robotaxi',
  promptFile: path.join(AGENT_DIR, 'prompt.md'),
  settingsFile: path.join(AGENT_DIR, '.settings.json'),
  // Every run_command lands here, as a candidate for a console tool.
  toolBacklog: path.join(REPO_DIR, 'docs', 'tool-backlog.md'),
  // Pages that may talk to the bridge: the dashboard and the Vite dev server.
  origins: (env.AGENT_ORIGINS || 'http://localhost,http://127.0.0.1,http://localhost:5173,http://127.0.0.1:5173')
    .split(',').map((s) => s.trim()).filter(Boolean),
};
