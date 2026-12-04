'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CoreClient } = require('../../native/core');
const { processStart } = require('../../native/process');

// A core started by `hc server start` is a child of the user's service manager,
// not of the test, so it outlives a test process that is interrupted before
// `t.after` runs. Each core's folder records its owner. An interrupt stops this
// process's cores, and each process stops cores whose owner has gone.
const OWNER = 'owner.json';
const live = new Map();
let swept = false;
let trapped = false;

function stopCore(hc, env) {
  try {
    execFileSync(hc, ['server', 'stop'], { env, timeout: 10000, stdio: 'ignore' });
  } catch { /* already stopped */ }
}

function ownerAlive({ pid, start }) {
  try { return processStart(pid) === start; } catch { return false; }
}

function sweepAbandoned(hc) {
  if (swept) return;
  swept = true;
  for (const name of fs.readdirSync(os.tmpdir())) {
    if (!name.startsWith('hr-')) continue;
    const root = path.join(os.tmpdir(), name);
    let owner;
    try { owner = JSON.parse(fs.readFileSync(path.join(root, OWNER), 'utf8')); } catch { continue; }
    if (ownerAlive(owner)) continue;
    stopCore(hc, { ...process.env, ...owner.env });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function trapInterrupts() {
  if (trapped) return;
  trapped = true;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      for (const [root, { hc, env }] of live) {
        stopCore(hc, env);
        fs.rmSync(root, { recursive: true, force: true });
      }
      process.kill(process.pid, signal);
    });
  }
}

function isolatedCore(t, extra = () => ({})) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-'));
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(HC_|HERDR_|TMUX)/.test(key)));
  Object.assign(env, {
    HC_SESSION: 'proof',
    XDG_RUNTIME_DIR: path.join(root, 'run'),
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
  });
  Object.assign(env, extra(root, env));
  fs.mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  const hc = process.env.HERDR_TEST_HC || 'hc';
  sweepAbandoned(hc);
  trapInterrupts();
  const coreEnv = Object.fromEntries(['HC_SESSION', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME', 'XDG_DATA_HOME',
    'XDG_CONFIG_HOME'].map(key => [key, env[key]]));
  fs.writeFileSync(path.join(root, OWNER), JSON.stringify({
    pid: process.pid, start: processStart(process.pid), env: coreEnv,
  }));
  live.set(root, { hc, env });
  let started = false;
  let client;
  const cleanups = [];
  const command = args => JSON.parse(execFileSync(hc, args, {
    env, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      client?.close();
      try {
        if (started) command(['server', 'stop']);
      } finally {
        live.delete(root);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
  const status = command(['server', 'start']);
  started = true;
  client = new CoreClient({ binary: hc, env });
  return { root, env, hc, command, client, coreId: status.core.id, corePid: status.pid,
    beforeStop: cleanup => cleanups.push(cleanup) };
}

async function duringFileEvent(file, action, predicate = () => true, timeoutMs = 10000) {
  const directory = path.dirname(file);
  let watcher;
  let timer;
  let done;
  const ready = new Promise((resolve, reject) => {
    done = resolve;
    watcher = fs.watch(directory, () => {
      if (fs.existsSync(file) && predicate()) resolve();
    });
    watcher.on('error', reject);
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${file}.`)), timeoutMs);
  });
  // Attach a rejection handler before starting the asynchronous action.
  ready.catch(() => {});
  try {
    const result = await action();
    if (fs.existsSync(file) && predicate()) done();
    await ready;
    return result;
  } finally {
    watcher.close();
    clearTimeout(timer);
  }
}

module.exports = { isolatedCore, duringFileEvent, sweepAbandoned };
