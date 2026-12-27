'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { captureLocal, processStart } = require('../../native/capture');
const { SnapshotStore } = require('../../native/store');
const { restore } = require('../../native/restore');
const { HostControl } = require('../../native/control');
const { layout } = require('./fixtures');
const effects = require('../support/side-effects');

const SESSION = '12345678-1234-1234-1234-123456789abc';
const PLAIN = ['claude', '--resume', SESSION];
const JSON_VALUE = '{"hooks": {"Stop": []}, "env": {"TOKEN": "a b\'$HOME;secret"}}';

// Starts one stand-in Claude process per option list, each with its session
// record, and captures them through the real process inspection.
async function capture(t, ...options) {
  return captureIn(t, {}, ...options);
}

// `startCwd` records a conversation that began elsewhere than the process is now.
async function captureIn(t, { startCwd }, ...options) {
  const directory = fs.realpathSync(effects.tempDir(t, 'hr-settings-'));
  const sessions = path.join(directory, 'sessions');
  fs.mkdirSync(sessions);
  if (startCwd) {
    const project = path.join(directory, 'projects', 'p');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, `${SESSION}.jsonl`), JSON.stringify({ cwd: startCwd }) + '\n');
  }
  const terminals = [];
  const byPid = new Map();
  for (const [i, extra] of options.entries()) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'x', '--resume', SESSION, ...extra], {
      argv0: 'claude', cwd: directory, env: { ...process.env, CLAUDE_CONFIG_DIR: directory }, stdio: 'ignore',
    });
    await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
    effects.process(t, child.pid);
    fs.writeFileSync(path.join(sessions, `${child.pid}.json`),
      JSON.stringify({ pid: child.pid, procStart: processStart(child.pid), sessionId: SESSION }));
    byPid.set(child.pid, { pid: child.pid, tool: 'claude' });
    terminals.push({ address: `t${i + 1}`, state: 'live', pid: child.pid });
  }
  const value = layout(terminals.map(terminal => terminal.address));
  const before = {
    async request(method) {
      if (method === 'doc.get') return { version: 1, value };
      if (method === 'server.status') return { core: { id: 'core' }, version: '0.1.21' };
      return { terminals };
    },
  };
  const snapshot = await captureLocal(before, {
    host: 'h', boot: 'b', claudeConfigDir: directory, inventory: async () => ({ byPid, children: new Map() }),
  });
  return { directory, snapshot };
}

// A core that lost every terminal, so a restore must start each program again.
function lostCore(snapshot, { refuse = false } = {}) {
  const launched = [];
  return {
    launched,
    close() {},
    async request(method, params) {
      if (method === 'hello') return { version: '0.1.21' };
      if (method === 'doc.get') return { version: 1, value: structuredClone(snapshot.layout) };
      if (method === 'terminal.list') return { terminals: [] };
      if (method === 'terminal.run') {
        if (refuse) throw new Error(`cannot run ${params.argv.join(' ')}`);
        launched.push(params.argv);
        return { address: `n${launched.length}`, state: 'live' };
      }
      return {};
    },
  };
}

const verifySession = async program => ({ id: program.session });

test('a restored Claude gets the --settings value it had, and one without it gets none', async t => {
  const { directory, snapshot } = await capture(t, ['--model', 'opus', '--settings', JSON_VALUE], ['--model', 'opus']);
  const state = path.join(directory, 'state');
  const store = new SnapshotStore(state);
  store.save(snapshot);
  assert.equal(fs.statSync(state).mode & 0o777, 0o700);
  for (const name of fs.readdirSync(state).filter(file => file.endsWith('.json'))) {
    assert.equal(fs.statSync(path.join(state, name)).mode & 0o777, 0o600, name);
  }
  const core = lostCore(snapshot);
  await restore(core, store.load(), { stateDir: state, host: 'h', verifySession, shell: '/usr/bin/nu' });
  // An unknown shell is not wrapped, so these are the program's own words.
  assert.deepEqual(core.launched.map(argv => argv.slice(argv.indexOf('claude'))),
    [[...PLAIN, '--settings', JSON_VALUE], PLAIN]);
});

test('a settings path is saved absolute, and only the last option before -- counts', async t => {
  const { directory, snapshot } = await capture(t,
    ['--settings', JSON_VALUE, '--settings=conf/settings.json', '--', '--settings', 'prompt'],
    ['--settings', '/etc/claude.json']);
  assert.deepEqual(snapshot.programs.map(program => program.settings),
    [path.join(directory, 'conf', 'settings.json'), '/etc/claude.json']);
});

test('a relative settings path follows the conversation start, not where the process moved', async t => {
  const { snapshot } = await captureIn(t, { startCwd: '/work/start' }, ['--settings', 'conf/settings.json']);
  assert.equal(snapshot.programs[0].settings, '/work/start/conf/settings.json');
});

test('a snapshot too large to read back is refused, and the last one stays', async t => {
  const { directory, snapshot } = await capture(t, []);
  const store = new SnapshotStore(path.join(directory, 'state'));
  store.save(snapshot);
  const huge = structuredClone(snapshot);
  huge.at += 1;
  huge.programs[0].settings = `{"note": "${'x'.repeat(8 * 1024 * 1024)}"}`;
  assert.throws(() => store.save(huge), { message: 'Snapshot is too large to save.' });
  assert.equal(store.load().at, snapshot.at);
  assert.equal(store.list().length, 1);
});

test('the restore preview does not show a settings value', async t => {
  const { directory, snapshot } = await capture(t, ['--settings', JSON_VALUE]);
  // The preview confirms the conversation from its transcript.
  const project = path.join(directory, 'projects', 'p');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, `${SESSION}.jsonl`), '{}\n');
  const config = { stateDir: path.join(directory, 'state'), session: 'default' };
  const host = new HostControl(config, { connect: () => lostCore(snapshot) });
  host.options = { host: 'h', boot: 'b' };
  host.store.save(snapshot);
  const preview = await host.preview();
  assert.deepEqual(preview.actions[0].command, [...PLAIN, '--settings', '<saved settings>']);
  assert.ok(!JSON.stringify(preview).includes('secret'));
});

test('a failed launch does not repeat a settings value in its error', async t => {
  const { directory, snapshot } = await capture(t, ['--settings', JSON_VALUE]);
  await assert.rejects(
    restore(lostCore(snapshot, { refuse: true }), snapshot, { stateDir: directory, host: 'h', verifySession }),
    { message: 'Herdr Core could not start the program for pane pane-0.' });
});
