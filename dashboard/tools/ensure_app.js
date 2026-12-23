// Builds the web app (dashboard/app -> app/dist, which git ignores) when dist
// is missing or older than the app's sources, so a fresh clone serves /app.
// Runs before the server starts (npm prestart). In the container, app/node_modules
// is a volume of Linux packages (docker-compose.yml), apart from the host's.
// A failed build is reported and the server starts anyway.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const APP = path.join(__dirname, '..', 'app');
const INDEX = path.join(APP, 'dist', 'index.html');
const SOURCES = ['src', 'public', 'index.html', 'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json'];

function newest(p) {
  if (!fs.existsSync(p)) return 0;
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.mtimeMs;
  return fs.readdirSync(p).reduce((m, name) => Math.max(m, newest(path.join(p, name))), 0);
}

const built = fs.existsSync(INDEX) ? fs.statSync(INDEX).mtimeMs : 0;
const changed = Math.max(...SOURCES.map((s) => newest(path.join(APP, s))));
if (built && built >= changed) {
  console.log('app: dist is up to date');
  process.exit(0);
}

console.log(built ? 'app: sources changed since the last build; building' : 'app: not built yet; building (the first build installs its packages, a few minutes)');
try {
  const installed = path.join(APP, 'node_modules', '.package-lock.json');
  if (!fs.existsSync(installed) || fs.statSync(installed).mtimeMs < fs.statSync(path.join(APP, 'package-lock.json')).mtimeMs) {
    // install, not ci: ci deletes node_modules itself, which fails when it is a volume mount.
    execSync('npm install --no-audit --no-fund', { cwd: APP, stdio: 'inherit' });
  }
  execSync('npm run build', { cwd: APP, stdio: 'inherit' });
  console.log('app: built');
} catch (e) {
  console.error(`app: build failed (${e.message.split('\n')[0]}); /app answers 503 until it builds`);
}
