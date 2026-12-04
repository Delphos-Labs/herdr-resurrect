'use strict';

// A test process can stop before `t.after` runs: Ctrl-C, a runner timeout, or
// a killed shell. Nothing it registered may outlive it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { processStart } = require('../../native/process');
const { owner, until } = require('../support/owner');

const effects = path.resolve(__dirname, '../support/side-effects.js');

function alive(pid) {
  try { processStart(pid); return true; } catch { return false; }
}

const script = `
  const { spawn } = require('node:child_process');
  const effects = require(${JSON.stringify(effects)});
  const t = { after() {} };
  const directory = effects.tempDir(t, 'hr-effects-');
  const worker = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  worker.unref();
  effects.process(t, worker.pid);
  console.log(JSON.stringify({ directory, worker: worker.pid }));
  setInterval(() => {}, 1000);
`;

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`${signal} releases a test process's folders and processes`, { timeout: 20000 }, async () => {
    const { child, exited, directory, worker } = await owner(script);
    assert.ok(fs.existsSync(directory) && alive(worker));
    child.kill(signal);
    assert.equal(await exited, null, 'the signal is re-raised, so the exit status still shows it');
    await until(() => !alive(worker), 'the worker to stop');
    assert.equal(fs.existsSync(directory), false);
  });
}

test('the next process releases what a killed owner left', { timeout: 20000 }, async t => {
  const { child, exited, directory, worker } = await owner(script);
  t.after(() => {
    try { process.kill(worker, 'SIGKILL'); } catch { /* already stopped */ }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  child.kill('SIGKILL');
  await exited;
  assert.ok(fs.existsSync(directory) && alive(worker), 'SIGKILL cannot run any cleanup');
  const sweep = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(effects)}).sweep()`],
    { encoding: 'utf8', timeout: 10000 });
  assert.equal(sweep.status, 0, sweep.stderr);
  await until(() => !alive(worker), 'the worker to stop');
  assert.equal(fs.existsSync(directory), false);
});

test('a resource is released when its test ends and leaves no ledger entry', async t => {
  let directory;
  await t.test('inner', inner => { directory = require(effects).tempDir(inner, 'hr-effects-'); });
  assert.equal(fs.existsSync(directory), false);
  const ledger = path.join(os.tmpdir(), `herdr-resurrect-tests-${process.getuid()}`, `${process.pid}.json`);
  assert.equal(fs.existsSync(ledger), false);
});
