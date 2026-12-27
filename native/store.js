'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const lockfile = require('proper-lockfile');
const { validateLayout } = require('./layout');

function privateDirectory(directory) {
  if (!path.isAbsolute(directory)) throw new Error('State directory must be absolute.');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe state directory.');
  if (typeof process.getuid === 'function') {
    if (stat.uid !== process.getuid()) throw new Error('State directory belongs to another user.');
    if (stat.mode & 0o077) fs.chmodSync(directory, 0o700);
  }
}

const READ_LIMIT = 8 * 1024 * 1024;

function readJson(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > READ_LIMIT) throw new Error('Invalid snapshot file.');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new Error('State file belongs to another user.');
    }
    try { return JSON.parse(fs.readFileSync(fd, 'utf8')); } catch (error) {
      if (error instanceof SyntaxError) throw new SyntaxError('Invalid private recovery-state JSON.');
      throw error;
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function atomicJson(directory, name, value, beforeRename = () => {}) {
  if (path.basename(name) !== name || name === '.' || name === '..') throw new Error('Invalid state filename.');
  const target = path.join(directory, name);
  const temp = path.join(directory, `.${name}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    beforeRename();
    fs.renameSync(temp, target);
    if (process.platform !== 'win32') {
      const parent = fs.openSync(directory, 'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function validateSnapshot(value) {
  if (value?.format !== 1 || typeof value.host !== 'string' || !value.host
    || typeof value.boot !== 'string' || !value.boot || !Number.isFinite(value.at)
    || !Array.isArray(value.programs)) throw new Error('Unsupported snapshot.');
  const references = new Set(validateLayout(value.layout));
  const seen = new Set();
  for (const program of value.programs) {
    if (!references.has(program.terminal) || seen.has(program.terminal)
      || !['exact', 'tool', 'unresolved', 'unsupported', 'shell'].includes(program.state)) {
      throw new Error('Invalid snapshot program record.');
    }
    seen.add(program.terminal);
  }
  if (seen.size !== references.size) throw new Error('Snapshot is missing program records.');
  return value;
}

// Each pane's program record, keyed by the pane's layout identity. A pane
// keeps its identity when a restore gives it a new terminal.
function panePrograms(snapshot) {
  const byTerminal = new Map(snapshot.programs.map(program => [program.terminal, program]));
  const byPane = new Map();
  function visit(node) {
    if (node.type === 'block') byPane.set(node.id, byTerminal.get(node.content.terminal));
    else node.children.forEach(visit);
  }
  for (const space of snapshot.layout.spaces) for (const tab of space.tabs) visit(tab.root);
  return byPane;
}

const restorable = program => ['exact', 'tool'].includes(program?.state);
const sameProcess = (a, b) => Boolean(a && b) && a.pid === b.pid && a.start === b.start;

class SnapshotStore {
  constructor(directory, { retain = 60, beforeRename } = {}) {
    if (!Number.isInteger(retain) || retain < 1) throw new Error('Invalid snapshot retention.');
    this.directory = directory;
    this.retain = retain;
    this.beforeRename = beforeRename;
    privateDirectory(directory);
  }

  // The newest valid state. A damaged last.json falls back to the newest
  // readable retained snapshot, so one bad file cannot stop recovery or saving.
  load() {
    try {
      const value = readJson(path.join(this.directory, 'last.json'));
      return value === null ? null : validateSnapshot(value);
    } catch (error) {
      const retained = this.list()[0];
      if (!retained) throw error;
      return retained.snapshot;
    }
  }

  list() {
    return fs.readdirSync(this.directory)
      .filter(file => /^snapshot-\d+-[a-f0-9-]+\.json$/.test(file))
      .flatMap(file => {
        try { return [{ name: file, snapshot: validateSnapshot(readJson(path.join(this.directory, file))) }]; }
        catch { return []; }
      })
      .sort((a, b) => b.snapshot.at - a.snapshot.at);
  }

  save(value) {
    validateSnapshot(value);
    const release = lockfile.lockSync(this.directory, {
      lockfilePath: path.join(this.directory, '.capture.lock'), stale: 10000, update: 5000,
    });
    try {
      const previous = this.load();
      if (previous && previous.host !== value.host) throw new Error('Snapshot host identity changed.');
      if (previous && value.at <= previous.at) throw new Error('Capture is older than the saved state.');
      const ended = new Map((value.ended || []).map(item => [item.terminal, item]));
      // Herdr Core treats an exit with a code and a kill as final.
      const closed = terminal => {
        const end = ended.get(terminal);
        return Boolean(end) && (end.reason === 'killed' || end.reason === 'exited' && end.exitCode === 0);
      };
      const targets = new Map([...(previous ? panePrograms(previous) : [])].filter(([, program]) => restorable(program)));
      const fresh = panePrograms(value);
      // A core that lost its own state shows none of the saved panes. That is
      // lost layout, not the user's choice, so the saved work stays.
      const restarted = previous && (previous.boot !== value.boot || previous.core?.id !== value.core?.id);
      if (restarted && targets.size && ![...targets.keys()].some(pane => fresh.has(pane))
        && ![...targets.values()].every(program => closed(program.terminal))) {
        return { saved: false, reason: 'layout-lost', snapshot: previous };
      }
      const paneOf = new Map([...fresh].map(([pane, program]) => [program.terminal, pane]));
      value = {
        ...value,
        programs: value.programs.map(program => {
          const saved = targets.get(paneOf.get(program.terminal));
          if (!saved || restorable(program)) return program;
          // The saved program ended while its terminal survived, the user
          // closed the terminal, or the recovered program exited cleanly.
          // Each is the user's choice, so the pane's new state replaces it.
          // A recovered program that ended with an error after it was last
          // seen running was lost again, so its exit code decides first.
          const gone = ['shell', 'unsupported'].includes(program.state);
          const exit = program.recovery?.exitAt >= (saved.verified_at ?? previous.at) ? program.recovery.exit : undefined;
          const ended = exit !== undefined ? exit === 0 : sameProcess(saved.root, program.root);
          // The same conversation already runs in another pane. Keeping this
          // target would start it a second time at the next loss.
          const elsewhere = saved.state === 'exact' && value.programs.some(other => other !== program
            && other.state === 'exact' && other.tool === saved.tool && other.session === saved.session);
          if (closed(program.terminal) || closed(saved.terminal) || elsewhere || gone && ended) return program;
          // Otherwise the program was lost. Keep what to restore, and record
          // what the pane shows now beside it.
          return {
            ...saved, terminal: program.terminal, verified_at: saved.verified_at ?? previous.at,
            observed: { state: program.state, reason: program.reason,
              ...(program.recovery ? { recovery: program.recovery } : {}) },
          };
        }),
      };
      // A file over the read limit would replace every readable snapshot in turn.
      // A restore ticket wraps the snapshot, so it needs room under the same limit.
      if (Buffer.byteLength(JSON.stringify(value)) > READ_LIMIT - 64 * 1024) throw new Error('Snapshot is too large to save.');
      const name = `snapshot-${value.at}-${randomUUID()}.json`;
      atomicJson(this.directory, name, value);
      atomicJson(this.directory, 'last.json', value, this.beforeRename);
      const versions = fs.readdirSync(this.directory)
        .filter(file => /^snapshot-\d+-[a-f0-9-]+\.json$/.test(file))
        .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]) || a.localeCompare(b));
      for (const old of versions.slice(this.retain)) fs.unlinkSync(path.join(this.directory, old));
      return { saved: true, snapshot: value };
    } finally {
      release();
    }
  }
}

module.exports = {
  SnapshotStore, validateSnapshot, privateDirectory, readJson, atomicJson, panePrograms,
};
