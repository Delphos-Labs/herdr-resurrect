'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  beginAttempt, failAttempt, readRecovery, recoveryPaths, ATTEMPT_LIMIT, ATTEMPT_WINDOW_MS,
} = require('../../native/recovery');

function directory(t) {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'resurrect-recovery-'));
  t.after(() => fs.rmSync(value, { recursive: true, force: true }));
  return value;
}

const attempt = (overrides = {}) => ({
  terminal: 't3', host: 'host-a', coreId: 'core-a', pid: 100, start: '500', tool: 'claude', ...overrides,
});

test('failed automatic restarts of one terminal are bounded, then allowed again later', t => {
  const dir = directory(t);
  for (let index = 0; index < ATTEMPT_LIMIT; index++) beginAttempt(dir, attempt({ pid: 100 + index }), { now: 1000 + index });
  assert.throws(() => beginAttempt(dir, attempt({ pid: 200 }), { now: 2000 }), /stopped retrying/);
  assert.throws(() => beginAttempt(dir, attempt({ pid: 201 }), { now: 3000 }), /stopped retrying/,
    'a refused attempt does not extend the limit window');
  assert.doesNotThrow(() => beginAttempt(dir, attempt({ pid: 202 }),
    { now: 1000 + ATTEMPT_LIMIT + ATTEMPT_WINDOW_MS }));
  assert.doesNotThrow(() => beginAttempt(dir, attempt({ terminal: 't4' }), { now: 2000 }), 'another terminal is unaffected');
  assert.throws(() => beginAttempt(dir, attempt({ terminal: '../x' })), /Invalid local terminal/);
});

test('a restart that a capture verified does not count against the limit', t => {
  const dir = directory(t);
  for (let index = 0; index < 10; index++) {
    // Each launch was seen running before the next loss, as after repeated reboots.
    const verified = index ? { pid: 99 + index, start: '500' } : undefined;
    assert.doesNotThrow(() => beginAttempt(dir, attempt({ pid: 100 + index }), { now: 1000 + index, verified }));
  }
});

test('a result belongs only to the process that the recovery started', t => {
  const dir = directory(t);
  const target = beginAttempt(dir, attempt());
  assert.deepEqual(Object.keys(readRecovery(dir, 't3', { pid: 100, start: '500' })), ['at']);
  assert.equal(readRecovery(dir, 't3', { pid: 100, start: '501' }), null, 'a reused process ID is not this recovery');
  fs.writeFileSync(target.exitFile, '100 7\n');
  const read = readRecovery(dir, 't3', { pid: 100, start: '500' });
  assert.equal(read.exit, 7);
  assert.ok(Math.abs(read.exitAt - Date.now()) < 60000);
  fs.writeFileSync(target.exitFile, '999 0\n');
  assert.equal(readRecovery(dir, 't3', { pid: 100, start: '500' }).exit, undefined, 'a stale exit record is ignored');
  failAttempt(dir, attempt(), 'transcript is missing');
  assert.equal(readRecovery(dir, 't3', { pid: 100, start: '500' }).error, 'transcript is missing');
  beginAttempt(dir, attempt({ pid: 101 }));
  assert.equal(fs.existsSync(target.exitFile), false, 'a new attempt clears the old exit record');
  assert.equal(readRecovery(dir, 't9', { pid: 1, start: '1' }), null);
});

test('the resume script keeps the terminal, shows the exit code and never reruns the program', t => {
  const dir = directory(t);
  const script = path.resolve(__dirname, '../../bin/native-resume.sh');
  const exitFile = path.join(dir, 't3.exit');
  const counter = path.join(dir, 'runs');
  const run = code => spawnSync('/bin/sh', [script, exitFile, 'claude', '3', '/bin/sh', '-c', 'echo shell-open "$@"',
    '/bin/sh', '-c', `echo run >> "${counter}"; echo program-ran "$1"; exit ${code}`, 'name', 'two words'],
  { encoding: 'utf8' });
  const failed = run(7);
  assert.equal(failed.status, 0, 'the shell replaces the failed program');
  assert.equal(failed.stdout, 'program-ran two words\nshell-open\n', 'the shell does not receive the program words');
  assert.match(failed.stderr, /claude ended with exit code 7/);
  assert.match(fs.readFileSync(exitFile, 'utf8'), /^\d+ 7\n$/);
  const clean = run(0);
  assert.equal(clean.stderr, '');
  assert.match(fs.readFileSync(exitFile, 'utf8'), /^\d+ 0\n$/);
  assert.equal(fs.readFileSync(counter, 'utf8'), 'run\nrun\n');
});
