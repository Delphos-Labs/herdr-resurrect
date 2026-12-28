'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { captureLocal, paneAgents } = require('../../native/capture');
const { layout } = require('./fixtures');
const effects = require('../support/side-effects');

test('parent agents do not inherit their subagents as competing identities', () => {
  const root = { pid: 1, tool: 'bash' };
  const agent = { pid: 2, tool: 'opencode' };
  const worker = { pid: 3, tool: 'claude' };
  const inventory = {
    byPid: new Map([[1, root], [2, agent], [3, worker]]),
    children: new Map([[1, [agent]], [2, [worker]]]),
  };
  assert.deepEqual(paneAgents(1, inventory), [agent]);
});

test('Antigravity is an agent root, not an unsupported parent of its tool processes', () => {
  const agent = { pid: 1, tool: 'agy' };
  const tool = { pid: 2, tool: 'claude' };
  const inventory = {
    byPid: new Map([[1, agent], [2, tool]]),
    children: new Map([[1, [tool]]]),
  };
  assert.deepEqual(paneAgents(1, inventory), [agent]);
});

test('cycles cannot hang process discovery, and parallel roots stay ambiguous', () => {
  const root = { pid: 1, tool: 'bash' };
  const a = { pid: 2, tool: 'opencode' };
  const b = { pid: 3, tool: 'claude' };
  const inventory = {
    byPid: new Map([[1, root], [2, a], [3, b]]),
    children: new Map([[1, [root, a, b]]]),
  };
  assert.deepEqual(paneAgents(1, inventory), [a, b]);
});

test('a changing core document cannot become an apparently consistent snapshot', async () => {
  let version = 0;
  const core = {
    async request(method) {
      if (method === 'doc.get') return { version: ++version, value: layout(['t1']) };
      if (method === 'server.status') return { core: { id: 'core' }, version: '0.1.21' };
      if (method === 'terminal.list') return { terminals: [] };
      throw new Error('unexpected method');
    },
  };
  await assert.rejects(captureLocal(core, {
    host: 'h', boot: 'b', inventory: async () => ({ byPid: new Map(), children: new Map() }),
  }), /Layout changed during capture/);
});

test('100 panes share one process inventory; unavailable terminals stay explicit', async () => {
  const terminals = Array.from({ length: 100 }, (_, i) => `t${i}`);
  let inventories = 0;
  const core = {
    async request(method) {
      if (method === 'doc.get') return { version: 1, value: layout(terminals) };
      if (method === 'server.status') return { core: { id: 'core' }, version: '0.1.21' };
      if (method === 'terminal.list') return { terminals: [] };
      throw new Error('unexpected method');
    },
  };
  const snapshot = await captureLocal(core, {
    host: 'h', boot: 'b',
    inventory: async () => {
      inventories++;
      return { byPid: new Map(), children: new Map() };
    },
  });
  assert.equal(inventories, 1);
  assert.equal(snapshot.programs.length, 100);
  assert.ok(snapshot.programs.every(p => p.state === 'unresolved' && p.reason === 'Terminal is not live.'));
});

test('capture records whether the Claude process set its profile variable', async t => {
  const { spawn } = require('node:child_process');
  const { claudeProfile } = require('../../native/capture');
  const start = env => {
    const child = spawn('sleep', ['30'], { env, stdio: 'ignore' });
    effects.process(t, child.pid);
    return child.pid;
  };
  const { CLAUDE_CONFIG_DIR: _unset, ...plain } = { ...process.env, HOME: '/home/u' };
  const unset = { directory: '/home/u/.claude', explicit: false };
  assert.deepEqual(claudeProfile(start(plain)), unset);
  assert.deepEqual(claudeProfile(start({ ...plain, CLAUDE_CONFIG_DIR: '' })), unset);
  assert.deepEqual(claudeProfile(start({ ...plain, CLAUDE_CONFIG_DIR: '/home/u/.claude' })),
    { directory: '/home/u/.claude', explicit: true });
});

// One machine kept the installer's account directory as the fallback. Every
// Claude started without the variable then lost its conversation at a restart.
test('a Claude without a profile variable is found in ~/.claude, whatever the configuration names', async t => {
  const { spawn } = require('node:child_process');
  const { processStart, unresolvedPanes } = require('../../native/capture');
  const home = effects.tempDir(t, 'hr-profile-');
  const { CLAUDE_CONFIG_DIR: _unset, ...plain } = process.env;
  const child = spawn('sleep', ['30'], { env: { ...plain, HOME: home }, cwd: home, stdio: 'ignore' });
  effects.process(t, child.pid);
  const row = { pid: child.pid, ppid: 1, tool: 'claude' };
  const core = {
    async request(method) {
      if (method === 'doc.get') return { version: 1, value: layout(['t1']) };
      if (method === 'server.status') return { core: { id: 'core' }, version: '0.1.21' };
      return { terminals: [{ address: 't1', state: 'live', pid: child.pid }] };
    },
  };
  const capture = () => captureLocal(core, {
    host: 'h', boot: 'b', claudeConfigDir: '/another/account',
    inventory: async () => ({ byPid: new Map([[child.pid, row]]), children: new Map() }),
  });
  assert.deepEqual(unresolvedPanes(await capture()),
    [{ terminal: 't1', reason: 'No process-specific session record.' }]);
  const sessionId = '12345678-1234-1234-1234-123456789abc';
  fs.mkdirSync(path.join(home, '.claude/sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, `.claude/sessions/${child.pid}.json`), JSON.stringify({
    pid: child.pid, procStart: processStart(child.pid), sessionId, cwd: home, kind: 'interactive',
  }), { mode: 0o600 });
  const snapshot = await capture();
  const [program] = snapshot.programs;
  assert.equal(program.state, 'exact', program.reason);
  assert.equal(program.session, sessionId);
  assert.equal(program.profile, path.join(home, '.claude'));
  assert.equal(program.profileExplicit, false);
  assert.deepEqual(unresolvedPanes(snapshot), []);
});

test('only live panes with an unidentified program are reported as unresolved', () => {
  const { unresolvedPanes } = require('../../native/capture');
  const root = { pid: 1, start: '1' };
  assert.deepEqual(unresolvedPanes({ programs: [
    { terminal: 't1', state: 'exact', root }, { terminal: 't2', state: 'shell', root },
    { terminal: 't3', state: 'unsupported', root }, { terminal: 't4', state: 'unresolved', reason: 'Terminal is not live.' },
    { terminal: 't5', state: 'unresolved', reason: 'why', root },
  ] }), [{ terminal: 't5', reason: 'why' }]);
});
