// node --test: tools/ensure_app.js is a start-time script, not compiled by tsc.
// Each case runs a copy of it against a throwaway app tree.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'tools', 'ensure_app.js');

function scratchApp(buildScript) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-app-'));
  // Stands in for dashboard/package.json, which makes the script CommonJS. Without it Node takes
  // the module type from whatever package.json sits above the temp dir (e.g. a "type": "module"
  // one at / in the agent container) and the copy fails with "require is not defined".
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'dashboard', private: true, type: 'commonjs' }));
  fs.mkdirSync(path.join(root, 'tools'));
  fs.copyFileSync(SCRIPT, path.join(root, 'tools', 'ensure_app.js'));
  const app = path.join(root, 'app');
  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  fs.mkdirSync(path.join(app, 'dist'));
  fs.mkdirSync(path.join(app, 'node_modules'));
  fs.writeFileSync(path.join(app, 'src', 'main.tsx'), 'export {};\n');
  fs.writeFileSync(path.join(app, 'index.html'), '<!doctype html>\n');
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'app', private: true, scripts: { build: buildScript } }));
  fs.writeFileSync(path.join(app, 'package-lock.json'), '{}\n');
  // Packages count as installed, so no case runs npm install.
  fs.writeFileSync(path.join(app, 'node_modules', '.package-lock.json'), '{}\n');
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(app, 'node_modules', '.package-lock.json'), future, future);
  return { root, app, index: path.join(app, 'dist', 'index.html') };
}

function run(root) {
  return spawnSync(process.execPath, [path.join(root, 'tools', 'ensure_app.js')], { encoding: 'utf8' });
}

test('ensure_app leaves a dist newer than the sources untouched', (t) => {
  const s = scratchApp('node -e "process.exit(3)"');
  t.after(() => fs.rmSync(s.root, { recursive: true, force: true }));
  fs.writeFileSync(s.index, '<title>kept</title>\n');
  const later = new Date(Date.now() + 120_000);
  fs.utimesSync(s.index, later, later);

  const r = run(s.root);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /dist is up to date/);
  assert.equal(fs.readFileSync(s.index, 'utf8'), '<title>kept</title>\n');
});

test('ensure_app reports a failed build and still lets the server start', (t) => {
  const s = scratchApp('node -e "process.exit(3)"');
  t.after(() => fs.rmSync(s.root, { recursive: true, force: true }));

  const r = run(s.root);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stderr, /build failed/);
  assert.equal(fs.existsSync(s.index), false);
});
