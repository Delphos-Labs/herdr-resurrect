'use strict';

// Unattended recovery against a real isolated core. "Core stop" below is an
// actual `hc server stop`, which ends every program as a machine stop does.
// The agents are stand-ins that write the same identity records as the real
// tools. No test here reboots a machine or runs a real signed-in agent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { isolatedCore } = require('./helpers');
const { layout } = require('../native/fixtures');
const { CoreClient } = require('../../native/core');
const { SnapshotStore } = require('../../native/store');
const { hostOptions, executable } = require('../../native/config');
const { captureLocal, processStart } = require('../../native/capture');
const { HostControl, record } = require('../../native/control');

const CLAUDE = n => `aaaaaaaa-0000-4000-8000-00000000000${n}`;
const AGY = 'bbbbbbbb-0000-4000-8000-000000000001';
const OPENCODE = 'ses_auto1';

async function until(check, label, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) { last = error; }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.${last ? ` Last error: ${last.message}` : ''}`);
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

function world(t) {
  const core = isolatedCore(t, root => ({
    HOME: root, CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
  }));
  const at = (...parts) => path.join(core.root, ...parts);
  const dirs = { bin: at('bin'), work: at('work'), state: at('snapshots'), claude: at('claude'), opencode: at('agents'),
    agy: at('.gemini', 'antigravity-cli'), broken: at('broken'), known: at('known') };
  for (const dir of [...Object.values(dirs), path.join(dirs.claude, 'sessions'), path.join(dirs.claude, 'projects', 'p'),
    path.join(dirs.agy, 'presence'), path.join(dirs.agy, 'conversations'), at('ready')]) fs.mkdirSync(dir, { recursive: true });
  const launches = at('launches');
  const options = at('options');
  const prelude = `#!${process.execPath}\nconst fs = require("node:fs"); const path = require("node:path");\n`
    + 'const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");\n'
    + 'const start = stat.slice(stat.lastIndexOf(") ") + 2).trim().split(/\\s+/)[19];\n'
    + `const launched = line => fs.appendFileSync(${JSON.stringify(launches)}, line + "\\n");\n`;
  fs.writeFileSync(path.join(dirs.bin, 'claude'), prelude
    + 'const [flag, id] = process.argv.slice(2); if (flag !== "--resume" || !id) process.exit(2);\n'
    + 'launched(`claude ${id}`);\n'
    + `if (fs.existsSync(path.join(${JSON.stringify(dirs.broken)}, id))) { console.log("cannot start"); process.exit(3); }\n`
    // Unlike process.title, this keeps the command line, as Claude does.
    + 'fs.writeFileSync("/proc/self/comm", "claude");\n'
    + 'const extra = process.argv.slice(4);\n'
    + `if (extra.length) fs.appendFileSync(${JSON.stringify(options)}, JSON.stringify([id, ...extra]) + "\\n");\n`
    + `fs.writeFileSync(path.join(${JSON.stringify(dirs.claude)}, "sessions", process.pid + ".json"),\n`
    + '  JSON.stringify({ pid: process.pid, procStart: start, sessionId: id }), { mode: 0o600 });\n'
    + 'console.log(`RUNNING ${id}`); process.stdin.resume();\n', { mode: 0o700 });
  fs.writeFileSync(path.join(dirs.bin, 'opencode'), prelude
    + 'const args = process.argv.slice(2);\n'
    + 'if (args[0] === "api") { const id = args[2].split("/").pop();\n'
    + `  if (!fs.existsSync(path.join(${JSON.stringify(dirs.known)}, id))) process.exit(1);\n`
    + '  console.log(JSON.stringify({ id, time: { created: 1 } })); process.exit(0); }\n'
    + 'if (args[0] !== "-s" || !args[1]) process.exit(2);\n'
    + 'launched(`opencode ${args[1]}`); process.title = "opencode";\n'
    + `fs.writeFileSync(path.join(${JSON.stringify(dirs.opencode)}, "opencode-" + process.pid + ".json"),\n`
    + '  JSON.stringify({ pid: process.pid, process_start: start, session_id: args[1], tool: "opencode" }), { mode: 0o600 });\n'
    + 'process.stdin.resume();\n', { mode: 0o700 });
  fs.writeFileSync(path.join(dirs.bin, 'agy'), '#!/bin/sh\n'
    + '[ "$#" = 2 ] && [ "$1" = --conversation ] || exit 2\n'
    + `echo "agy $2" >> '${launches}'\n`
    + `AGY_TEST_READY='${at('ready')}' exec flock --no-fork '${dirs.agy}/presence/'"$2.lock" `
    + `'${process.execPath}' '${path.resolve(__dirname, '../fixtures/agy.js')}' "$2"\n`, { mode: 0o700 });
  for (const n of [1, 2, 3, 4, 5]) {
    fs.writeFileSync(path.join(dirs.claude, 'projects', 'p', `${CLAUDE(n)}.jsonl`), JSON.stringify({ cwd: dirs.work }) + '\n');
  }
  fs.writeFileSync(path.join(dirs.known, OPENCODE), '');
  const db = new DatabaseSync(path.join(dirs.agy, 'conversations', `${AGY}.db`));
  db.exec('CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)');
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(AGY, 'trajectory');
  db.close();

  const config = {
    version: 1, stateDir: dirs.state, hc: executable(core.hc), intervalMs: 1000, session: 'proof',
    opencodeStateDir: dirs.opencode, claudeConfigDir: dirs.claude,
  };
  const configFile = at('recorder.json');
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const coreConfig = path.join(core.env.XDG_CONFIG_HOME, 'herdr-core');
  fs.mkdirSync(coreConfig, { recursive: true });
  fs.writeFileSync(path.join(coreConfig, 'config.toml'), `shell = ${JSON.stringify([process.execPath,
    path.resolve(__dirname, '../../bin/native-shell.js'), '--config', configFile, '--', '/bin/sh'])}\n`);
  const store = new SnapshotStore(dirs.state);
  const host = hostOptions(config);
  let boot = 'boot-a';

  const connected = async action => {
    const client = new CoreClient({ binary: core.hc, env: core.env });
    try { return await action(client); } finally { client.close(); }
  };
  const self = {
    core, dirs, store, config,
    connected,
    program: name => path.join(dirs.bin, name),
    run: argv => connected(client => client.request('terminal.run', {
      argv, cwd: dirs.work, keep: true, no_parent: true, no_notify: true, outlive_parent: true,
    })),
    setLayout: terminals => connected(async client => {
      const current = await client.request('doc.get', { name: 'herdr-app' });
      await client.request('doc.set', { name: 'herdr-app', version: current.version, value: layout(terminals) });
    }),
    terminals: () => connected(client => client.request('terminal.list', { all: true })).then(result => result.terminals),
    // One recorder cycle: capture, then save. Nothing else touches the core.
    record: () => connected(async client => {
      const fresh = await captureLocal(client, { ...host, boot, agyConfigDir: dirs.agy });
      return { fresh, result: store.save(fresh) };
    }),
    // The real recorder cycle, which also restores a lost layout.
    cycle: () => connected(client => record(client, store, { ...host, boot, agyConfigDir: dirs.agy },
      { ...config, shell: ['/bin/sh'] }, { PATH: core.env.PATH })),
    // Every program is lost, as when the machine stops; the next boot follows.
    stopCore() {
      core.command(['server', 'stop']);
      boot = `boot-${Date.now()}`;
      core.command(['server', 'start']);
    },
    launches: () => (fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n') : []),
    options: () => fs.readFileSync(options, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    screen: terminal => execFileSync(core.hc, ['read', terminal], { env: core.env, encoding: 'utf8', timeout: 10000 }),
    status: () => new HostControl(config, { connect: () => { throw new Error('Status must not connect.'); } }).status(),
  };
  return self;
}

const bySession = snapshot => Object.fromEntries(snapshot.programs.map(item => [item.terminal, item.session || item.state]));
const count = (lines, line) => lines.filter(item => item === line).length;

test('a core stop restores every supported program unattended and isolates each failure', { timeout: 90000 }, async t => {
  const w = world(t);
  const settings = '{"hooks": {"Stop": []}, "note": "a b\'$HOME;x"}';
  const a = await w.run([w.program('claude'), '--resume', CLAUDE(1), '--settings', settings]);
  const b = await w.run([w.program('claude'), '--resume', CLAUDE(2)]);
  const missing = await w.run([w.program('claude'), '--resume', CLAUDE(3)]);
  const failing = await w.run([w.program('claude'), '--resume', CLAUDE(4)]);
  const opencode = await w.run([w.program('opencode'), '-s', OPENCODE]);
  const agy = await w.run([w.program('agy'), '--conversation', AGY]);
  const other = await w.run(['sleep', '100000']);
  const all = [a, b, missing, failing, opencode, agy, other].map(terminal => terminal.address);
  await w.setLayout(all);
  const before = await until(async () => {
    const { fresh } = await w.record();
    return fresh.programs.filter(item => item.state === 'exact').length === 6 && fresh;
  }, 'the first complete capture');
  assert.deepEqual(bySession(before), {
    [a.address]: CLAUDE(1), [b.address]: CLAUDE(2), [missing.address]: CLAUDE(3), [failing.address]: CLAUDE(4),
    [opencode.address]: OPENCODE, [agy.address]: AGY, [other.address]: 'unsupported',
  });

  // One conversation disappears and one tool starts failing, then all is lost.
  fs.unlinkSync(path.join(w.dirs.claude, 'projects', 'p', `${CLAUDE(3)}.jsonl`));
  fs.writeFileSync(path.join(w.dirs.broken, CLAUDE(4)), '');
  w.stopCore();

  // No panel, no command and no input: only recorder cycles run from here.
  const after = await until(async () => {
    const { fresh, result } = await w.record();
    assert.equal(result.saved, true, 'saving continues during partial recovery');
    const state = Object.fromEntries(fresh.programs.map(item => [item.terminal, item]));
    return [a, b, opencode, agy].every(terminal => state[terminal.address].state === 'exact')
      && state[missing.address].recovery?.error && state[failing.address].recovery?.exit !== undefined
      && state[other.address].state === 'shell' && fresh;
  }, 'unattended recovery');
  // Same terminals, same conversations: the two same-folder sessions did not mix.
  assert.deepEqual(bySession(after), {
    [a.address]: CLAUDE(1), [b.address]: CLAUDE(2), [missing.address]: 'shell', [failing.address]: 'shell',
    [opencode.address]: OPENCODE, [agy.address]: AGY, [other.address]: 'shell',
  });
  const saved = Object.fromEntries(w.store.load().programs.map(item => [item.terminal, item]));
  assert.equal(saved[missing.address].session, CLAUDE(3), 'a failed pane keeps its saved identity');
  assert.match(saved[missing.address].observed.recovery.error, /transcript is missing/);
  assert.equal(saved[failing.address].session, CLAUDE(4));
  assert.equal(saved[failing.address].observed.recovery.exit, 3);
  assert.equal(saved[a.address].observed, undefined);
  assert.match(w.screen(missing.address), /could not restart claude: The saved Claude transcript is missing/);
  assert.match(w.screen(failing.address), /claude ended with exit code 3/);
  assert.match(w.screen(other.address), /cannot be restored automatically/);
  assert.deepEqual(w.status().snapshot.waiting.map(item => [item.terminal, item.session]).sort(),
    [[missing.address, CLAUDE(3)], [failing.address, CLAUDE(4)]].sort());

  // Each lost program started once. The missing conversation started nothing.
  const lines = w.launches();
  for (const line of [`claude ${CLAUDE(1)}`, `claude ${CLAUDE(2)}`, `opencode ${OPENCODE}`, `agy ${AGY}`, `claude ${CLAUDE(4)}`]) {
    assert.equal(count(lines, line), 2, `${line}: one original start and one recovery`);
  }
  assert.equal(count(lines, `claude ${CLAUDE(3)}`), 1);
  // Only the program started with settings has them, before and after recovery.
  const started = [CLAUDE(1), '--settings', settings];
  assert.deepEqual(w.options(), [started, started]);
  const live = (await w.terminals()).filter(terminal => terminal.state === 'live');
  assert.deepEqual(live.map(terminal => terminal.address).sort(), [...all].sort(), 'no terminal was added or lost');

  // New work after a partial recovery is saved, and the failed targets stay.
  const added = await w.run([w.program('claude'), '--resume', CLAUDE(5)]);
  await w.setLayout([...all, added.address]);
  await until(async () => (await w.record()).fresh.programs.find(item => item.terminal === added.address)?.state === 'exact',
    'the new conversation to be saved');
  const later = Object.fromEntries(w.store.load().programs.map(item => [item.terminal, item]));
  assert.equal(later[added.address].session, CLAUDE(5));
  assert.equal(later[missing.address].session, CLAUDE(3));

  // More recorder cycles and more clients start nothing.
  for (let index = 0; index < 3; index++) await w.record();
  assert.equal(w.launches().length, lines.length + 1);
});

test('closed tabs and ended programs stay closed, and a planned core restart keeps programs', { timeout: 90000 }, async t => {
  const w = world(t);
  const kept = await w.run([w.program('claude'), '--resume', CLAUDE(1)]);
  const closed = await w.run([w.program('claude'), '--resume', CLAUDE(2)]);
  const shell = await w.run([]);
  await w.setLayout([kept.address, closed.address, shell.address]);
  w.core.command(['send', shell.address, `${w.program('claude')} --resume ${CLAUDE(5)}`]);
  await until(async () => (await w.record()).fresh.programs.filter(item => item.state === 'exact').length >= 2
    && w.launches().length >= 3, 'the first capture');
  const typed = await until(async () => {
    const { fresh } = await w.record();
    const item = fresh.programs.find(program => program.terminal === shell.address);
    return item.state === 'exact' && item;
  }, 'the typed conversation');

  // A planned restart, such as a core update: the holder and programs survive.
  const pids = (await w.terminals()).map(terminal => [terminal.address, terminal.pid]);
  const started = w.launches().length;
  w.core.command(['server', 'restart']);
  await until(async () => (await w.record()).fresh.programs.every(item => item.state === 'exact'), 'capture after restart');
  assert.deepEqual((await w.terminals()).map(terminal => [terminal.address, terminal.pid]), pids);
  assert.equal(w.launches().length, started, 'a planned restart starts nothing');

  // The user ends the typed program; its shell survives. The recorder sees it.
  const record = JSON.parse(fs.readFileSync(path.join(w.dirs.claude, 'sessions',
    fs.readdirSync(path.join(w.dirs.claude, 'sessions')).find(name =>
      JSON.parse(fs.readFileSync(path.join(w.dirs.claude, 'sessions', name), 'utf8')).sessionId === typed.session)), 'utf8'));
  process.kill(record.pid, 'SIGTERM');
  await until(async () => {
    await w.record();
    return w.store.load().programs.find(item => item.terminal === shell.address).state === 'shell';
  }, 'the ended program to leave the saved state');

  // The user closes a tab after the last capture. The saved state still names it.
  await w.connected(client => client.request('terminal.kill', { terminal: closed.address }));
  assert.equal(w.store.load().programs.find(item => item.terminal === closed.address).session, CLAUDE(2));
  w.stopCore();
  await until(async () => {
    const { fresh } = await w.record();
    return fresh.programs.find(item => item.terminal === kept.address).state === 'exact';
  }, 'recovery of the remaining conversation');
  const lines = w.launches();
  assert.equal(count(lines, `claude ${CLAUDE(1)}`), 2, 'the open conversation came back once');
  assert.equal(count(lines, `claude ${CLAUDE(2)}`), 1, 'a tab closed after the last capture stays closed');
  assert.equal(count(lines, `claude ${typed.session}`), 1, 'a program the user ended stays ended');
  const terminals = Object.fromEntries((await w.terminals()).map(terminal => [terminal.address, terminal]));
  assert.equal(terminals[closed.address].state, 'finished');
  assert.equal(terminals[shell.address].state, 'live');
});

test('repeated failed restarts stop, and an interrupted recovery leaves one program per pane', { timeout: 120000 }, async t => {
  const w = world(t);
  const healthy = await w.run([w.program('claude'), '--resume', CLAUDE(1)]);
  const failing = await w.run([w.program('claude'), '--resume', CLAUDE(4)]);
  await w.setLayout([healthy.address, failing.address]);
  await until(async () => (await w.record()).fresh.programs.every(item => item.state === 'exact'), 'the first capture');
  fs.writeFileSync(path.join(w.dirs.broken, CLAUDE(4)), '');
  const settled = () => until(async () => {
    const { fresh } = await w.record();
    const state = Object.fromEntries(fresh.programs.map(item => [item.terminal, item]));
    return state[healthy.address].state === 'exact' && state[failing.address].recovery
      && (state[failing.address].recovery.exit !== undefined || state[failing.address].recovery.error)
      && state[failing.address].recovery;
  }, 'recovery to settle');
  for (let cycle = 1; cycle <= 3; cycle++) {
    w.stopCore();
    assert.equal((await settled()).exit, 3, `failed restart ${cycle} is visible`);
  }
  w.stopCore();
  assert.match((await settled()).error, /stopped retrying/);
  assert.match(w.screen(failing.address), /3 automatic restarts failed within 10 minutes; stopped retrying/);
  let lines = w.launches();
  assert.equal(count(lines, `claude ${CLAUDE(4)}`), 4, 'one original start and three bounded restarts');
  assert.equal(count(lines, `claude ${CLAUDE(1)}`), 5, 'a healthy pane is never limited by verified restarts');
  assert.equal(w.store.load().programs.find(item => item.terminal === failing.address).session, CLAUDE(4));

  // The core stops again while the recovery hooks are still starting programs.
  w.stopCore();
  w.stopCore();
  await settled();
  const live = (await w.terminals()).filter(terminal => terminal.state === 'live');
  assert.deepEqual(live.map(terminal => terminal.address).sort(), [healthy.address, failing.address].sort());
  // Count live stand-in processes by their identity records, not by name.
  const sessions = path.join(w.dirs.claude, 'sessions');
  const running = fs.readdirSync(sessions).map(name => JSON.parse(fs.readFileSync(path.join(sessions, name), 'utf8')))
    .filter(record => {
      try { return processStart(record.pid) === record.procStart; } catch { return false; }
    });
  assert.deepEqual(running.map(record => record.sessionId), [CLAUDE(1)], 'exactly one process runs the healthy conversation');
  // The first of the two stops can land before its hook has launched.
  const healthyLaunches = count(w.launches(), `claude ${CLAUDE(1)}`);
  assert.ok(healthyLaunches === 6 || healthyLaunches === 7, `at most one launch for each loss, got ${healthyLaunches}`);
  lines = w.launches();
  assert.equal(count(lines, `claude ${CLAUDE(4)}`), 4, 'the failing pane is still not retried');
});

test('a core that lost its own state gets the saved layout and programs back unattended', { timeout: 90000 }, async t => {
  const w = world(t);
  const a = await w.run([w.program('claude'), '--resume', CLAUDE(1)]);
  const b = await w.run([w.program('claude'), '--resume', CLAUDE(2)]);
  const other = await w.run(['sleep', '100000']);
  await w.setLayout([a, b, other].map(terminal => terminal.address));
  await until(async () => {
    const { fresh } = await w.record();
    return fresh.programs.filter(item => item.state === 'exact').length === 2;
  }, 'the first complete capture');

  // Actual core state loss: the core stops and its saved state is deleted.
  w.core.command(['server', 'stop']);
  for (const dir of [w.core.env.XDG_STATE_HOME, w.core.env.XDG_DATA_HOME]) fs.rmSync(dir, { recursive: true, force: true });
  w.stopCore();
  assert.deepEqual(await w.terminals(), [], 'the core lost every terminal');

  const first = await w.cycle();
  assert.equal(first.restored.started, 3);
  assert.equal(first.result.saved, true, 'saving resumes in the same cycle');
  const after = await until(async () => {
    const { snapshot, restored } = await w.cycle();
    assert.equal(restored, undefined, 'the restore runs once');
    return snapshot.programs.filter(item => item.state === 'exact').length === 2 && snapshot;
  }, 'the restored programs');
  assert.deepEqual(after.programs.map(item => item.session).filter(Boolean).sort(), [CLAUDE(1), CLAUDE(2)]);
  assert.equal(after.programs.length, 3, 'the unsupported pane returns as a shell');
  assert.equal(count(w.launches(), `claude ${CLAUDE(1)}`), 2);
  assert.equal(count(w.launches(), `claude ${CLAUDE(2)}`), 2);
  assert.equal((await w.terminals()).filter(terminal => terminal.state === 'live').length, 3);
});
