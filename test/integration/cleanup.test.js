'use strict';

// A test process can be stopped before `t.after` runs: Ctrl-C, a runner
// timeout, or a killed shell. Its core must not outlive it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { processStart } = require('../../native/process');

const helpers = path.join(__dirname, 'helpers.js');

function alive(pid) {
  try { processStart(pid); return true; } catch { return false; }
}

async function until(check, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

// Starts an isolated core in a separate process that never runs its after hooks.
async function owner() {
  const child = spawn(process.execPath, ['-e', `
    const { isolatedCore } = require(${JSON.stringify(helpers)});
    const core = isolatedCore({ after() {} });
    console.log(JSON.stringify({ root: core.root, pid: core.corePid }));
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise((resolve, reject) => {
    let text = '';
    child.stdout.on('data', chunk => {
      text += chunk;
      if (text.includes('\n')) resolve(text.split('\n')[0]);
    });
    child.on('exit', code => reject(new Error(`Owner exited early with ${code}.`)));
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  return { child, exited, ...JSON.parse(line) };
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`${signal} to a test process stops its core and removes its folder`, { timeout: 30000 }, async () => {
    const { child, exited, root, pid } = await owner();
    assert.ok(alive(pid));
    child.kill(signal);
    await exited;
    await until(() => !alive(pid), 'the core to stop');
    assert.equal(fs.existsSync(root), false);
  });
}

test('the next test process stops a core whose owner was killed', { timeout: 30000 }, async t => {
  const { child, exited, root, pid } = await owner();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  child.kill('SIGKILL');
  await exited;
  assert.ok(alive(pid), 'SIGKILL leaves the core running until a sweep');
  const sweep = spawnSync(process.execPath, ['-e',
    `require(${JSON.stringify(helpers)}).sweepAbandoned(process.env.HERDR_TEST_HC || 'hc')`],
  { encoding: 'utf8', timeout: 20000 });
  assert.equal(sweep.status, 0, sweep.stderr);
  await until(() => !alive(pid), 'the abandoned core to stop');
  assert.equal(fs.existsSync(root), false);
});
