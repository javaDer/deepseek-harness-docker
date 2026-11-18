'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');

const scriptPath = path.join(__dirname, 'superagent-init.cjs');
const script = fs.readFileSync(scriptPath, 'utf8');
const lock = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      dsh-context:
        specifier: 0.85.1
        version: 0.85.1
      dsh-superagent:
        specifier: link:/opt/dsh-superagent
        version: link:../../../../dsh-superagent
`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-profile-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profiles/web');
  fs.mkdirSync(path.join(profile, 'node_modules/.pnpm'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state/superagent'), { recursive: true });
  fs.writeFileSync(path.join(root, '.superagent-container.json'), '{"schema":1}');
  fs.writeFileSync(path.join(root, 'state/superagent/orchestrator.sqlite'), 'saved-state');
  fs.writeFileSync(path.join(profile, 'cordis.yml'), 'saved-config');
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({
    dependencies: { 'dsh-superagent': 'link:/opt/dsh-superagent', 'dsh-context': '0.85.1' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-context', 'dsh-superagent'] } },
  }));
  fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), lock);
  fs.writeFileSync(path.join(profile, 'node_modules/.pnpm/lock.yaml'), lock);
  const link = path.join(profile, 'node_modules/dsh-superagent');
  const run = () => {
    const exited = {};
    try {
      vm.runInNewContext(script, {
        require, console,
        process: { pid: process.pid, argv: ['node', scriptPath, '--profile', 'web'], env: { DSH_HOME: root }, exit: code => {
          assert.equal(code, 0); throw exited;
        } },
      }, { filename: scriptPath });
    } catch (error) { if (error !== exited) throw error; }
  };
  return { root, profile, link, run };
}

const legacy = '/root/.dsh/state/superagent-gitlab-test';
function savedWorkspaces(f) {
  const file = path.join(f.root, 'storages/workspace.json');
  const cache = path.join(f.root, 'storages/session_projcache/sessions/session.json');
  const overview = path.join(f.root, 'storages/dsh-context/overview-cache.v1.json');
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.mkdirSync(path.dirname(overview), { recursive: true });
  const workspace = {
    unit: { name: 'workspace', version: 2 }, global: { workspaceIds: ['main', 'child'] },
    tables: { workspaces: {
      main: { path: legacy, title: legacy, sessionIds: ['session'] },
      child: { path: legacy + '/work/example' },
      custom: { path: '/workspace/custom' },
      other: { path: legacy + '-other' },
    } },
  };
  const session = { version: 1, record: {
    identity: { cwd: legacy }, rows: { workingDirectory: { val: legacy + '/work/example', timestamp: 12 } },
    history: { message: legacy },
    contextTimeline: { commands: [{ cwd: legacy + '/work/example' }] },
  } };
  const overviewValue = { sessions: [{ session: { cwd: legacy + '/work/example' } }] };
  fs.writeFileSync(file, JSON.stringify(workspace));
  fs.writeFileSync(cache, JSON.stringify(session));
  fs.writeFileSync(overview, JSON.stringify(overviewValue));
  return { file, cache, overview, workspace, session, overviewValue };
}

test('migrates only legacy workspace and cached working-directory fields', t => {
  const f = fixture(t), saved = savedWorkspaces(f);
  const originals = [saved.file, saved.cache, saved.overview].map(file => fs.readFileSync(file, 'utf8'));
  const unrelated = path.join(f.root, 'storages/unrelated.json');
  fs.writeFileSync(unrelated, JSON.stringify({ path: legacy }));
  f.run();
  const expected = structuredClone(saved.workspace);
  expected.tables.workspaces.main.path = path.join(f.root, 'state/superagent');
  expected.tables.workspaces.child.path = path.join(f.root, 'state/superagent/work/example');
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.file)), expected);
  const session = structuredClone(saved.session);
  session.record.identity.cwd = path.join(f.root, 'state/superagent');
  session.record.rows.workingDirectory.val = path.join(f.root, 'state/superagent/work/example');
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.cache)), session);
  const overview = structuredClone(saved.overviewValue);
  overview.sessions[0].session.cwd = path.join(f.root, 'state/superagent/work/example');
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.overview)), overview);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), JSON.stringify({ path: legacy }));
  for (const [i, file] of [saved.file, saved.cache, saved.overview].entries()) {
    assert.equal(fs.readFileSync(file + '.before-state-path-migration', 'utf8'), originals[i]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const before = [saved.file, saved.cache, saved.overview].map(file => fs.statSync(file).mtimeMs);
  f.run();
  assert.deepEqual([saved.file, saved.cache, saved.overview].map(file => fs.statSync(file).mtimeMs), before);
});

test('preserves custom directories and leaves unrelated malformed JSON alone', t => {
  const f = fixture(t), saved = savedWorkspaces(f);
  saved.workspace.tables.workspaces.main.path = '/workspace/custom-main';
  saved.workspace.tables.workspaces.child.path = '/home/node/.dsh/state/superagent/work/already-migrated';
  fs.writeFileSync(saved.file, JSON.stringify(saved.workspace));
  const original = fs.readFileSync(saved.file, 'utf8');
  fs.writeFileSync(path.join(f.root, 'storages/unrelated.json'), 'not-json');
  f.run();
  assert.equal(fs.readFileSync(saved.file, 'utf8'), original);
  assert(!fs.existsSync(saved.file + '.before-state-path-migration'));
});

test('fails closed on corrupt workspace storage', t => {
  const f = fixture(t), saved = savedWorkspaces(f);
  fs.writeFileSync(saved.file, 'not-json');
  assert.throws(f.run, { name: 'SyntaxError' });
  assert.equal(fs.readFileSync(saved.file, 'utf8'), 'not-json');
});

test('repairs a transplanted pnpm link and lock without changing saved state or settings', t => {
  const f = fixture(t);
  fs.symlinkSync('../../../../../dsh-superagent', f.link);
  f.run();
  assert.equal(fs.readlinkSync(f.link), '/opt/dsh-superagent');
  assert.equal(fs.readFileSync(path.join(f.profile, 'pnpm-lock.yaml'), 'utf8'),
    lock.replace('version: link:../../../../dsh-superagent', 'version: link:' + path.relative(f.profile, '/opt/dsh-superagent')));
  assert.equal(fs.readFileSync(path.join(f.profile, 'node_modules/.pnpm/lock.yaml'), 'utf8'),
    fs.readFileSync(path.join(f.profile, 'pnpm-lock.yaml'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(f.profile, 'cordis.yml'), 'utf8'), 'saved-config');
  assert.equal(fs.readFileSync(path.join(f.root, 'state/superagent/orchestrator.sqlite'), 'utf8'), 'saved-state');
});

test('recovers a missing managed link', t => {
  const f = fixture(t);
  f.run();
  assert.equal(fs.readlinkSync(f.link), '/opt/dsh-superagent');
});

test('a second startup leaves a correct link and lock unchanged', t => {
  const f = fixture(t);
  fs.symlinkSync('/opt/dsh-superagent', f.link);
  f.run();
  const before = [fs.lstatSync(f.link).ino, fs.statSync(path.join(f.profile, 'pnpm-lock.yaml')).mtimeMs];
  f.run();
  assert.deepEqual([fs.lstatSync(f.link).ino, fs.statSync(path.join(f.profile, 'pnpm-lock.yaml')).mtimeMs], before);
});

test('refuses to overwrite a real package directory', t => {
  const f = fixture(t);
  fs.mkdirSync(f.link);
  fs.writeFileSync(path.join(f.link, 'user-file'), 'keep');
  assert.throws(f.run, /not a symlink/);
  assert.equal(fs.readFileSync(path.join(f.link, 'user-file'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(f.profile, 'pnpm-lock.yaml'), 'utf8'), lock);
});


test('restores a missing managed bundle while preserving installed plugins', t => {
  const f = fixture(t);
  const file = path.join(f.profile, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.dsh.profile.bundles.pop();
  fs.writeFileSync(file, JSON.stringify(manifest));
  f.run();
  const repaired = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(repaired.dependencies, manifest.dependencies);
  assert.deepEqual(repaired.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'dsh-context', 'dsh-superagent']);
  f.run();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), repaired);
});
