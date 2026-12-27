'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SnapshotStore } = require('../../native/store');
const { snapshot, layout } = require('./fixtures');
const { tempDir } = require('../support/side-effects');

function directory(t) {
  const value = tempDir(t, 'resurrect-store-');
  return value;
}

test('durable snapshots retain exact IDs after a new store opens', t => {
  const dir = directory(t);
  new SnapshotStore(dir).save(snapshot());
  assert.deepEqual(new SnapshotStore(dir).load(), snapshot());
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(dir, 'last.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
});

test('an interrupted atomic replacement leaves the last good snapshot', t => {
  const dir = directory(t);
  new SnapshotStore(dir).save(snapshot());
  const broken = new SnapshotStore(dir, { beforeRename: () => { throw new Error('power loss'); } });
  assert.throws(() => broken.save(snapshot({ at: 200 })), /power loss/);
  assert.deepEqual(new SnapshotStore(dir).load(), snapshot());
});

const root = (pid, start = 'start') => ({ pid, start });
const tracked = () => snapshot({
  core: { id: 'core-a' },
  programs: [
    { terminal: 't1', state: 'exact', tool: 'opencode', session: 'ses_one', root: root(11) },
    { terminal: 't2', state: 'exact', tool: 'claude', session: '12345678-1234-1234-1234-123456789abc', root: root(12) },
  ],
});

test('after a reboot, lost panes keep their targets while saving continues', t => {
  const store = new SnapshotStore(directory(t));
  store.save(tracked());
  const recovering = snapshot({ at: 200, boot: 'boot-b', core: { id: 'core-a' }, programs: [
    { terminal: 't1', state: 'unsupported', reason: 'No supported program was identified.', root: root(21) },
    { terminal: 't2', state: 'shell', root: root(22) },
  ] });
  assert.equal(store.save(recovering).saved, true);
  assert.deepEqual(store.load().programs.map(item => [item.session, item.observed.state]),
    [['ses_one', 'unsupported'], ['12345678-1234-1234-1234-123456789abc', 'shell']]);
  // One pane recovers. The other shows a failed recovery and keeps its target.
  const partial = snapshot({ at: 300, boot: 'boot-b', core: { id: 'core-a' }, programs: [
    { terminal: 't1', state: 'exact', tool: 'opencode', session: 'ses_one', root: root(21) },
    { terminal: 't2', state: 'shell', root: root(22), recovery: { at: 250, error: 'transcript is missing' } },
  ] });
  assert.equal(store.save(partial).saved, true);
  const [healthy, failed] = store.load().programs;
  assert.equal(healthy.observed, undefined);
  assert.deepEqual(healthy.root, root(21));
  assert.equal(failed.session, '12345678-1234-1234-1234-123456789abc');
  assert.equal(failed.observed.recovery.error, 'transcript is missing');
  assert.deepEqual(failed.root, root(12), 'the target keeps the process it was last verified under');
});

test('a program that ends while its terminal survives stays closed', t => {
  const store = new SnapshotStore(directory(t));
  store.save(tracked());
  store.save(snapshot({ at: 200, core: { id: 'core-a' }, programs: [
    { terminal: 't1', state: 'shell', root: root(11) },
    { terminal: 't2', state: 'unresolved', reason: 'No process-specific session record.', root: root(12) },
  ] }));
  const [ended, unknown] = store.load().programs;
  assert.equal(ended.state, 'shell');
  assert.equal(ended.session, undefined);
  assert.equal(unknown.session, '12345678-1234-1234-1234-123456789abc', 'an unreadable identity is not an exit');
});

test('a recovered program that exits cleanly stays closed; a failed one keeps its target', t => {
  const store = new SnapshotStore(directory(t));
  store.save(tracked());
  store.save(snapshot({ at: 200, boot: 'boot-b', core: { id: 'core-a' }, programs: [
    { terminal: 't1', state: 'shell', root: root(21), recovery: { at: 150, exit: 0, exitAt: 160 } },
    { terminal: 't2', state: 'shell', root: root(22), recovery: { at: 150, exit: 1, exitAt: 160 } },
  ] }));
  const [clean, failed] = store.load().programs;
  assert.equal(clean.state, 'shell');
  assert.equal(clean.session, undefined);
  assert.equal(failed.state, 'exact');
  assert.equal(failed.observed.recovery.exit, 1);
});

test('a recovered program that dies after it was seen running keeps its target', t => {
  const store = new SnapshotStore(directory(t));
  const running = at => snapshot({ at, boot: 'boot-b', core: { id: 'core-a' }, programs: [
    { terminal: 't1', state: 'exact', tool: 'opencode', session: 'ses_one', root: root(21), verified_at: at },
    { terminal: 't2', state: 'exact', tool: 'claude', session: '12345678-1234-1234-1234-123456789abc',
      root: root(22), verified_at: at },
  ] });
  store.save(running(200));
  // Killed by a signal under the resume script: same terminal process, code 137.
  const killed = running(300);
  killed.programs[0] = { terminal: 't1', state: 'shell', root: root(21), recovery: { at: 150, exit: 137, exitAt: 250 } };
  // A stale exit record from before the program was last seen is not evidence.
  killed.programs[1] = { terminal: 't2', state: 'shell', root: root(22), recovery: { at: 150, exit: 137, exitAt: 180 } };
  store.save(killed);
  const [lost, endedByUser] = store.load().programs;
  assert.equal(lost.session, 'ses_one');
  assert.equal(lost.observed.recovery.exit, 137);
  assert.equal(endedByUser.state, 'shell');
});

test('a target is dropped when its conversation already runs in another pane', t => {
  const store = new SnapshotStore(directory(t));
  store.save(tracked());
  store.save(snapshot({ at: 200, boot: 'boot-b', core: { id: 'core-a' }, programs: [
    { terminal: 't1', state: 'shell', root: root(21), recovery: { at: 150, exit: 3, exitAt: 160 } },
    { terminal: 't2', state: 'exact', tool: 'opencode', session: 'ses_one', root: root(22) },
  ] }));
  assert.deepEqual(store.load().programs.map(item => [item.terminal, item.state, item.session]),
    [['t1', 'shell', undefined], ['t2', 'exact', 'ses_one']]);
});

test('new work in a fallback shell replaces the unrecovered target', t => {
  const store = new SnapshotStore(directory(t));
  store.save(tracked());
  store.save(snapshot({ at: 200, boot: 'boot-b', core: { id: 'core-a' }, programs: [
    { terminal: 't1', state: 'shell', root: root(21), recovery: { at: 150, error: 'missing' } },
    { terminal: 't2', state: 'shell', root: root(22) },
  ] }));
  store.save(snapshot({ at: 300, boot: 'boot-b', core: { id: 'core-a' }, programs: [
    { terminal: 't1', state: 'exact', tool: 'claude', session: 'aaaaaaaa-1234-1234-1234-123456789abc', root: root(21) },
    { terminal: 't2', state: 'shell', root: root(22) },
  ] }));
  const [replaced, waiting] = store.load().programs;
  assert.equal(replaced.session, 'aaaaaaaa-1234-1234-1234-123456789abc');
  assert.equal(replaced.observed, undefined);
  assert.equal(waiting.observed.state, 'shell');
});

test('a core that lost its layout cannot erase saved work, and late captures cannot roll back state', t => {
  const store = new SnapshotStore(directory(t));
  store.save(tracked());
  const empty = { at: 200, layout: { spaces: [] }, programs: [] };
  assert.equal(store.save(snapshot({ ...empty, boot: 'boot-b', core: { id: 'core-a' } })).reason, 'layout-lost');
  assert.equal(store.save(snapshot({ ...empty, core: { id: 'core-b' } })).reason, 'layout-lost');
  assert.equal(store.load().at, 100);
  assert.throws(() => store.save(snapshot({ at: 50 })), /older/);
  assert.throws(() => store.save(snapshot({ at: 200, host: 'another-host' })), /host identity changed/);
});

test('tabs the user closed stay closed, in the same core and after a restart', t => {
  const store = new SnapshotStore(directory(t));
  store.save(tracked());
  const one = snapshot({ at: 200, core: { id: 'core-a' }, layout: layout(['t2']),
    programs: [tracked().programs[1]] });
  assert.equal(store.save(one).saved, true);
  assert.deepEqual(store.load().programs.map(item => item.terminal), ['t2']);
  const none = snapshot({ at: 300, boot: 'boot-b', core: { id: 'core-a' }, layout: { spaces: [] }, programs: [],
    ended: [{ terminal: 't2', reason: 'killed', exitCode: null }] });
  assert.equal(store.save(none).saved, true);
  assert.equal(store.load().programs.length, 0);
});

test('a pane keeps its target when a restore gives it a new terminal', t => {
  const store = new SnapshotStore(directory(t));
  store.save(tracked());
  store.save(snapshot({ at: 200, boot: 'boot-b', core: { id: 'core-b' }, layout: layout(['t7', 't8']), programs: [
    { terminal: 't7', state: 'shell', root: root(31) },
    { terminal: 't8', state: 'exact', tool: 'claude', session: '12345678-1234-1234-1234-123456789abc', root: root(32) },
  ] }));
  const [moved] = store.load().programs;
  assert.equal(moved.terminal, 't7');
  assert.equal(moved.session, 'ses_one');
});

test('retention is bounded, and a damaged last.json falls back to the newest valid snapshot', t => {
  const dir = directory(t);
  const store = new SnapshotStore(dir, { retain: 2 });
  for (const at of [100, 200, 300]) store.save(snapshot({ at }));
  assert.equal(fs.readdirSync(dir).filter(f => f.startsWith('snapshot-')).length, 2);
  fs.writeFileSync(path.join(dir, 'last.json'), '{broken');
  const newest = fs.readdirSync(dir).filter(f => f.startsWith('snapshot-300-'))[0];
  fs.writeFileSync(path.join(dir, newest), '{"format":1,"trunc');
  assert.equal(store.load().at, 200, 'a truncated retained snapshot is skipped too');
  assert.equal(store.save(snapshot({ at: 400 })).saved, true);
  assert.equal(store.load().at, 400);
  for (const file of fs.readdirSync(dir)) if (/^(last|snapshot-)/.test(file)) fs.writeFileSync(path.join(dir, file), '{broken');
  assert.throws(() => store.load(), SyntaxError, 'no valid state is an error, not an empty workspace');
});

test('another writer lock is preserved and unsafe directories are refused', t => {
  const dir = directory(t);
  const store = new SnapshotStore(dir);
  fs.mkdirSync(path.join(dir, '.capture.lock'));
  assert.throws(() => store.save(snapshot()), { code: 'ELOCKED' });
  assert.equal(fs.statSync(path.join(dir, '.capture.lock')).isDirectory(), true);
  assert.throws(() => new SnapshotStore('relative/path'), /absolute/);
  if (process.platform !== 'win32') {
    const link = path.join(dir, 'link');
    fs.symlinkSync(dir, link);
    assert.throws(() => new SnapshotStore(link), /Unsafe/);
  }
});

test('an expired lock from an abrupt stop does not block future captures forever', t => {
  const dir = directory(t);
  const store = new SnapshotStore(dir);
  store.save(snapshot());
  const lock = path.join(dir, '.capture.lock');
  fs.mkdirSync(lock);
  const expired = new Date(Date.now() - 60000);
  fs.utimesSync(lock, expired, expired);
  assert.equal(store.save(snapshot({ at: 200 })).saved, true);
  assert.equal(store.load().at, 200);
});

test('partial agent loss retains its known conversation without marking its identity fresh', t => {
  const store = new SnapshotStore(directory(t));
  store.save(snapshot());
  const next = snapshot({
    at: 200,
    programs: [
      { terminal: 't1', state: 'shell', reason: 'Lost program recovered as a shell.' },
      { terminal: 't2', state: 'exact', tool: 'claude', session: '12345678-1234-1234-1234-123456789abc' },
    ],
  });
  store.save(next);
  const retained = store.load().programs[0];
  assert.equal(retained.session, 'ses_one');
  assert.equal(retained.verified_at, 100);
  assert.equal(retained.observed.state, 'shell');
  assert.equal(next.programs[0].state, 'shell');
});

test('a snapshot too large to read back is refused, and the last one stays', t => {
  const store = new SnapshotStore(tempDir(t, 'hr-store-'));
  store.save(snapshot());
  const huge = snapshot({ at: 101 });
  huge.programs[1].settings = 'x'.repeat(8 * 1024 * 1024);
  assert.throws(() => store.save(huge), { message: 'Snapshot is too large to save.' });
  assert.equal(store.load().at, 100);
  assert.equal(store.list().length, 1);
});
