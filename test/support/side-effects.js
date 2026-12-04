'use strict';

// Every test resource that outlives a test's own process goes through here:
// temporary folders, Herdr cores, systemd user units, and detached processes.
//
// - When a test ends, its resources are released in reverse order.
// - SIGINT, SIGTERM and SIGHUP release every resource of this process, then
//   re-raise the signal. A Ctrl-C or a runner timeout skips `t.after`.
// - A ledger file per process records the resources that can be released by
//   data alone. The first use in a later process releases the ledger of any
//   owner that has gone, which covers SIGKILL.
//
// `defer` takes an in-process cleanup, such as closing a client. It runs at the
// end of the test and on a signal, but cannot survive SIGKILL.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { processStart } = require('../../native/process');

const LEDGERS = path.join(os.tmpdir(), `herdr-resurrect-tests-${process.getuid()}`);
const CORE_ENV = ['HC_SESSION', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME'];
const lists = new Map();
const persisted = new Map();
let nextId = 1;
let ready = false;
let owner;

function sameProcess(pid, start) {
  try { return processStart(pid) === start; } catch { return false; }
}

// The environment without the caller's own Herdr session, so a stop can only
// reach the core named by the recorded variables.
function cleanEnv(extra) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(HC_|HERDR_|TMUX)/.test(key)));
  return { ...env, ...extra };
}

function release(resource) {
  switch (resource.kind) {
    case 'dir':
      fs.rmSync(resource.path, { recursive: true, force: true });
      return undefined;
    case 'core':
      try {
        execFileSync(resource.hc, ['server', 'stop'], {
          env: cleanEnv(resource.env), timeout: 10000, stdio: 'ignore',
        });
      } catch { /* not running */ }
      return undefined;
    case 'unit':
      try {
        execFileSync('systemctl', ['--user', 'stop', resource.unit], { timeout: 10000, stdio: 'ignore' });
      } catch { /* not loaded */ }
      return undefined;
    case 'process':
      if (sameProcess(resource.pid, resource.start)) {
        try { process.kill(resource.pid, 'SIGTERM'); } catch { /* already gone */ }
      }
      return undefined;
    case 'call':
      return resource.call();
    default:
      throw new Error(`Unknown test resource ${resource.kind}.`);
  }
}

function writeLedger() {
  const file = path.join(LEDGERS, `${process.pid}.json`);
  if (!persisted.size) {
    fs.rmSync(file, { force: true });
    return;
  }
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ ...owner, resources: [...persisted.values()] }), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function sweep() {
  fs.mkdirSync(LEDGERS, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(LEDGERS)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(LEDGERS, name);
    let ledger;
    try { ledger = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (ledger.pid === process.pid || sameProcess(ledger.pid, ledger.start)) continue;
    for (const resource of ledger.resources.reverse()) {
      try { release(resource); } catch { /* best effort for a dead owner */ }
    }
    fs.rmSync(file, { force: true });
  }
}

function onSignal(signal) {
  for (const list of lists.values()) {
    for (const resource of list.reverse()) {
      try {
        Promise.resolve(release(resource)).catch(() => {});
      } catch { /* keep releasing the rest */ }
    }
  }
  lists.clear();
  persisted.clear();
  writeLedger();
  process.kill(process.pid, signal);
}

function start() {
  if (ready) return;
  ready = true;
  owner = { pid: process.pid, start: processStart(process.pid) };
  sweep();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, onSignal);
}

function track(t, resource) {
  start();
  if (!lists.has(t)) {
    lists.set(t, []);
    t.after(async () => {
      const list = lists.get(t) || [];
      lists.delete(t);
      let failure;
      for (const item of list.reverse()) {
        try { await release(item); } catch (error) { failure ??= error; }
        if (persisted.delete(item.id)) writeLedger();
      }
      if (failure) throw failure;
    });
  }
  const item = { id: nextId++, ...resource };
  lists.get(t).push(item);
  if (item.kind !== 'call') {
    persisted.set(item.id, item);
    writeLedger();
  }
  return item;
}

module.exports = {
  tempDir(t, prefix) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    track(t, { kind: 'dir', path: directory });
    return directory;
  },
  core(t, hc, env) {
    track(t, { kind: 'core', hc, env: Object.fromEntries(CORE_ENV.map(key => [key, env[key]])) });
  },
  unit(t, unit) {
    track(t, { kind: 'unit', unit });
  },
  process(t, pid) {
    track(t, { kind: 'process', pid, start: processStart(pid) });
  },
  defer(t, call) {
    track(t, { kind: 'call', call });
  },
  sweep,
};
