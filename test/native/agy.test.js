'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readIdentity, resumeArgv } = require('../../native/identity');
const { verifySession } = require('../../native/sessions');

const first = '12345678-1234-1234-1234-123456789abc';
const second = '87654321-4321-4321-4321-cba987654321';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-agy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agyConfigDir = path.join(root, 'agy');
  const procRoot = path.join(root, 'proc');
  fs.mkdirSync(path.join(agyConfigDir, 'presence'), { recursive: true });
  function process(pid, start = '20') {
    fs.mkdirSync(path.join(procRoot, `${pid}`, 'fd'), { recursive: true });
    fs.mkdirSync(path.join(procRoot, `${pid}`, 'fdinfo'), { recursive: true });
    const fields = Array(20).fill('0');
    fields[19] = start;
    fs.writeFileSync(path.join(procRoot, `${pid}`, 'stat'), `${pid} (agy) ${fields.join(' ')}`);
    return { pid, start, tool: 'agy' };
  }
  function lock(pid, session, { descriptor = '4', held = true, owner = pid } = {}) {
    const file = path.join(agyConfigDir, 'presence', `${session}.lock`);
    fs.writeFileSync(file, '', { mode: 0o600 });
    fs.symlinkSync(file, path.join(procRoot, `${pid}`, 'fd', descriptor));
    const inode = fs.statSync(file).ino;
    fs.writeFileSync(path.join(procRoot, `${pid}`, 'fdinfo', descriptor),
      `ino:\t${inode}\n${held ? `lock:\t1: FLOCK  ADVISORY  WRITE ${owner} 08:40:${inode} 0 EOF\n` : ''}`);
    return file;
  }
  function database(session, stored = session) {
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.join(agyConfigDir, 'conversations'), { recursive: true });
    const file = path.join(agyConfigDir, 'conversations', `${session}.db`);
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT)');
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('trajectory-one', stored);
    db.close();
    return file;
  }
  return { root, agyConfigDir, procRoot, process, lock, database };
}

test('agy resolves distinct same-directory conversations from process-held locks', t => {
  const f = fixture(t);
  const a = f.process(101);
  const b = f.process(102);
  f.lock(101, first);
  f.lock(102, second);
  for (const [process, session] of [[a, first], [b, second]]) {
    const identity = readIdentity(process, f);
    assert.equal(identity.state, 'exact');
    assert.equal(identity.tool, 'agy');
    assert.equal(identity.session, session);
    assert.deepEqual(resumeArgv(identity), ['agy', '--conversation', session]);
  }
});

test('agy refuses stale processes, unlocked files and another process lock', t => {
  for (const variant of ['stale', 'unlocked', 'other-pid', 'missing-start']) {
    const f = fixture(t);
    const process = f.process(101);
    f.lock(101, first, { held: variant !== 'unlocked', owner: variant === 'other-pid' ? 102 : 101 });
    if (variant === 'stale') process.start = '19';
    if (variant === 'missing-start') delete process.start;
    assert.equal(readIdentity(process, f).state, 'unresolved', variant);
  }
});

test('agy uses the current held lock, not the launch argument or workspace cache', t => {
  const f = fixture(t);
  const process = { ...f.process(101), argv: ['agy', '--conversation', first] };
  f.lock(101, first, { held: false });
  f.lock(101, second, { descriptor: '5' });
  assert.equal(readIdentity(process, f).session, second);
});

test('agy refuses ambiguous locks, malformed IDs, wrong inodes and replaced lock paths', t => {
  for (const variant of ['ambiguous', 'invalid', 'inode', 'symlink', 'replaced']) {
    const f = fixture(t);
    const process = f.process(101);
    const file = f.lock(101, variant === 'invalid' ? 'not-a-session' : first);
    if (variant === 'ambiguous') f.lock(101, second, { descriptor: '5' });
    if (variant === 'inode') {
      const info = path.join(f.procRoot, '101', 'fdinfo', '4');
      fs.writeFileSync(info, fs.readFileSync(info, 'utf8').replace(`08:40:${fs.statSync(file).ino}`, '08:40:0'));
    }
    if (variant === 'symlink') {
      fs.renameSync(file, file + '.real');
      fs.symlinkSync(file + '.real', file);
    }
    if (variant === 'replaced') {
      fs.renameSync(file, file + '.old');
      fs.writeFileSync(file, '');
      fs.unlinkSync(path.join(f.procRoot, '101', 'fd', '4'));
      fs.symlinkSync(file + '.old', path.join(f.procRoot, '101', 'fd', '4'));
    }
    assert.equal(readIdentity(process, f).state, 'unresolved', variant);
  }
});

test('agy verification checks the saved database identity without running an agent', async t => {
  const f = fixture(t);
  f.database(first);
  const result = await verifySession({ state: 'exact', tool: 'agy', session: first, cwd: f.root }, {
    agyConfigDir: f.agyConfigDir,
    run: async () => { throw new Error('verification must not launch an agent'); },
  });
  assert.equal(result.id, first);
  assert.equal(result.trajectory, 'trajectory-one');
});

test('agy verification refuses absent, empty, corrupt, mismatched, ambiguous and symlinked databases', async t => {
  for (const variant of ['missing', 'empty', 'corrupt', 'mismatch', 'ambiguous', 'symlink']) {
    const f = fixture(t);
    const file = f.database(first, variant === 'mismatch' ? second : first);
    if (variant === 'missing') fs.unlinkSync(file);
    if (variant === 'empty') fs.writeFileSync(file, '');
    if (variant === 'corrupt') fs.writeFileSync(file, 'not sqlite');
    if (variant === 'ambiguous') {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(file);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('trajectory-two', first);
      db.close();
    }
    if (variant === 'symlink') {
      fs.renameSync(file, file + '.real');
      fs.symlinkSync(file + '.real', file);
    }
    await assert.rejects(verifySession({ state: 'exact', tool: 'agy', session: first }, {
      agyConfigDir: f.agyConfigDir,
    }), /Antigravity/);
  }
});
