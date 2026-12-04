'use strict';

// A core started by `hc server start` belongs to the user's service manager,
// not to the test, so an interrupted test must stop it explicitly.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { processStart } = require('../../native/process');
const { owner, until } = require('../support/owner');

const helpers = path.join(__dirname, 'helpers.js');
const effects = path.resolve(__dirname, '../support/side-effects.js');
const script = `
  const { isolatedCore } = require(${JSON.stringify(helpers)});
  const core = isolatedCore({ after() {} });
  console.log(JSON.stringify({ root: core.root, pid: core.corePid }));
  setInterval(() => {}, 1000);
`;

function alive(pid) {
  try { processStart(pid); return true; } catch { return false; }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`${signal} to a test process stops its core and removes its folder`, { timeout: 30000 }, async () => {
    const { child, exited, root, pid } = await owner(script);
    assert.ok(alive(pid));
    child.kill(signal);
    await exited;
    await until(() => !alive(pid), 'the core to stop');
    assert.equal(fs.existsSync(root), false);
  });
}

test('the next test process stops a core whose owner was killed', { timeout: 30000 }, async t => {
  const { child, exited, root, pid } = await owner(script);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  child.kill('SIGKILL');
  await exited;
  assert.ok(alive(pid), 'SIGKILL leaves the core running until a sweep');
  const sweep = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(effects)}).sweep()`],
    { encoding: 'utf8', timeout: 20000 });
  assert.equal(sweep.status, 0, sweep.stderr);
  await until(() => !alive(pid), 'the abandoned core to stop');
  assert.equal(fs.existsSync(root), false);
});
