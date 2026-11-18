'use strict';
const fs = require('node:fs');
const path = require('node:path');

// This variant owns a dedicated Web instance. Never turn an existing personal
// profile into an autonomous-agent deployment or reset its saved settings.
if (process.argv.slice(2).some(arg => ['--version', '--help', '-h'].includes(arg))) process.exit(0);
const args = process.argv.slice(2);
const published = process.env.DSH_SUPERAGENT_PUBLIC_PORT;
if (published && (!/^[1-9]\d{0,4}$/.test(published) || Number(published) > 65535))
  throw Error('DSH_SUPERAGENT_PUBLIC_PORT must be a valid port number');
const profileAt = args.indexOf('--profile');
if (profileAt >= 0 && args[profileAt + 1] !== 'web') process.exit(0);
if (args.length && args[0] !== 'web' && args[0] !== '--profile') process.exit(0);
const root = process.env.DSH_HOME;
if (!root || !path.isAbsolute(root) || root === '/') throw Error('Super Agent requires an absolute DSH_HOME');
const marker = path.join(root, '.superagent-container.json');
const profile = path.join(root, 'profiles/web');
const state = path.join(root, 'state/superagent');
const storageRoot = path.join(root, 'storages');
const legacyState = '/root/.dsh/state/superagent-gitlab-test';
function repairPersistedPaths() {
  const files = [];
  const workspaceStore = path.join(storageRoot, 'workspace.json');
  if (fs.existsSync(workspaceStore)) files.push(workspaceStore);
  const overviewCache = path.join(storageRoot, 'dsh-context/overview-cache.v1.json');
  if (fs.existsSync(overviewCache)) files.push(overviewCache);
  const sessionRoot = path.join(storageRoot, 'session_projcache/sessions');
  if (fs.existsSync(sessionRoot)) {
    for (const entry of fs.readdirSync(sessionRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json')) files.push(path.join(sessionRoot, entry.name));
    }
  }
  for (const file of files) {
    const original = fs.readFileSync(file, 'utf8');
    const persisted = JSON.parse(original);
    let changed = false;
    const migrate = value => {
      if (typeof value !== 'string' || (value !== legacyState && !value.startsWith(legacyState + '/'))) return value;
      changed = true;
      return state + value.slice(legacyState.length);
    };
    if (file === workspaceStore) {
      for (const workspace of Object.values(persisted.tables?.workspaces || {})) {
        if (workspace && typeof workspace.path === 'string') workspace.path = migrate(workspace.path);
      }
    } else if (file === overviewCache) {
      for (const entry of persisted.sessions || []) {
        if (entry?.session && typeof entry.session.cwd === 'string') entry.session.cwd = migrate(entry.session.cwd);
      }
    } else {
      const record = persisted.record;
      if (record?.identity && typeof record.identity.cwd === 'string') record.identity.cwd = migrate(record.identity.cwd);
      if (record?.rows?.workingDirectory && typeof record.rows.workingDirectory.val === 'string')
        record.rows.workingDirectory.val = migrate(record.rows.workingDirectory.val);
    }
    if (!changed) continue;
    const backup = file + '.before-state-path-migration';
    if (!fs.existsSync(backup)) fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    const temporary = file + '.tmp-' + process.pid;
    fs.writeFileSync(temporary, JSON.stringify(persisted, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  }
}
function repairProfileLink() {
  const source = '/opt/dsh-superagent';
  const link = path.join(profile, 'node_modules/dsh-superagent');
  const existing = fs.lstatSync(link, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink())
    throw Error('Super Agent plugin path is not a symlink; left unchanged: ' + link);
  const manifestFile = path.join(profile, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const bundles = manifest.dsh?.profile?.bundles;
  if (!Array.isArray(bundles)) throw Error('Super Agent profile bundle list is invalid');
  if (!bundles.includes('dsh-superagent')) {
    bundles.push('dsh-superagent');
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
  }
  // pnpm's template-relative lock entry is invalid after copying to DSH_HOME.
  // Rebase it to this volume so subsequent plugin installs keep the right target.
  for (const name of ['pnpm-lock.yaml', 'node_modules/.pnpm/lock.yaml']) {
    const lock = path.join(profile, name);
    if (!fs.existsSync(lock)) continue;
    const text = fs.readFileSync(lock, 'utf8');
    const repaired = text.replace(/(      dsh-superagent:\n        specifier: link:\/opt\/dsh-superagent\n        version: )link:[^\r\n]+/g, '$1link:' + path.relative(profile, source));
    if (text !== repaired) fs.writeFileSync(lock, repaired);
  }
  if (!existing || fs.readlinkSync(link) !== source) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    if (existing) fs.unlinkSync(link);
    fs.symlinkSync(source, link);
  }
}
if (fs.existsSync(marker)) {
  const saved = JSON.parse(fs.readFileSync(marker, 'utf8'));
  if (saved.schema !== 1 || !fs.existsSync(path.join(profile, 'cordis.yml')) || !fs.existsSync(path.join(state, 'orchestrator.sqlite')))
    throw Error('Super Agent data is incomplete; restore its dedicated volume before starting');
  repairProfileLink();
  repairPersistedPaths();
  process.exit(0);
}
for (const name of ['profiles', 'sessions', '.credentials.yaml', 'state']) {
  if (fs.existsSync(path.join(root, name))) throw Error('Super Agent needs its own empty data volume; existing DSH data was left unchanged');
}
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
const temporary = path.join(root, '.superagent-init-' + process.pid);
fs.mkdirSync(temporary, { mode: 0o700 });
try {
  fs.cpSync('/opt/deepseek-harness/superagent-template/profiles', path.join(temporary, 'profiles'), { recursive: true, verbatimSymlinks: true });
  fs.mkdirSync(path.join(temporary, 'state/superagent'), { recursive: true, mode: 0o700 });
  fs.copyFileSync('/opt/deepseek-harness/superagent-defaults/orchestrator.sqlite', path.join(temporary, 'state/superagent/orchestrator.sqlite'));
  fs.chmodSync(path.join(temporary, 'state/superagent/orchestrator.sqlite'), 0o600);
  fs.renameSync(path.join(temporary, 'profiles'), path.join(root, 'profiles'));
  fs.renameSync(path.join(temporary, 'state'), path.join(root, 'state'));
  fs.writeFileSync(marker, JSON.stringify({ schema: 1, profile: 'web', initializedAt: new Date().toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
} finally { fs.rmSync(temporary, { recursive: true, force: true }); }
repairProfileLink();
console.log('Super Agent initialized in its dedicated volume; sources and processing are off until configured.');
