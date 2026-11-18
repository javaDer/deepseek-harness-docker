'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { render } = require('./superagent-model-patch.cjs');

test('renders literal values that settings validation accepts', () => {
  const patch = render({ MODEL_BASE_URL: 'http://10.0.0.1:13425/v1', MODEL_ID: 'group/smart-split', MODEL_CONTEXT_WINDOW: '131072' });
  assert.doesNotMatch(patch, /!!js/);
  assert.match(patch, /baseURL: "http:\/\/10\.0\.0\.1:13425\/v1"/);
  assert.match(patch, /- id: "group\/smart-split"\n {12}name: "group\/smart-split"\n {12}contextWindow: 131072\n/);
  assert.match(patch, /provider: tokenhub\n {4}model: "group\/smart-split"\n$/);
});

test('falls back to the TokenHub defaults for unset or empty variables', () => {
  const patch = render({ MODEL_BASE_URL: '', MODEL_ID: '' });
  assert.match(patch, /baseURL: "http:\/\/10\.41\.94\.143:18080\/v1"/);
  assert.match(patch, /model: "deepseek-v4\.1-flash"/);
  assert.match(patch, /contextWindow: 262144/);
});

test('quotes values so they cannot inject YAML', () => {
  const patch = render({ MODEL_ID: 'x"\n- id: evil' });
  assert.match(patch, /model: "x\\"\\n- id: evil"\n$/);
  assert.equal(patch.split('\n- id: ').length, 2);
});

test('rejects an invalid context window', () => {
  assert.throws(() => render({ MODEL_CONTEXT_WINDOW: 'big' }), /positive integer/);
  assert.throws(() => render({ MODEL_CONTEXT_WINDOW: '-1' }), /positive integer/);
});

test('writes the overlay atomically with private permissions', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-model-patch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'model.cordis.patch.yml');
  execFileSync(process.execPath, [path.join(__dirname, 'superagent-model-patch.cjs'), target], { env: { MODEL_ID: 'm' } });
  assert.match(fs.readFileSync(target, 'utf8'), /model: "m"/);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['model.cordis.patch.yml']);
});
