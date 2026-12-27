'use strict';

const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const { validateLayout } = require('./layout');
const { readIdentity, claudeSettings } = require('./identity');
const { captureTool, listReviews } = require('./tools');
const { processStart } = require('./process');
const { readRecovery } = require('./recovery');
const { verifySession } = require('./sessions');

const execute = promisify(execFile);
const AGENTS = new Set(['opencode', 'claude', 'agy']);
const SUPPORTED = new Set([...AGENTS, 'tuicr', 'btop', 'gh-dash', 'gh']);

async function processInventory() {
  if (process.platform !== 'linux') {
    throw new Error('The checkpoint-1 live process adapter supports Linux only.');
  }
  const { stdout } = await execute('ps', ['-eo', 'pid=,ppid=,comm='], {
    maxBuffer: 16 * 1024 * 1024, timeout: 10000,
  });
  const children = new Map();
  const byPid = new Map();
  for (const line of stdout.trim().split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const row = { pid: Number(match[1]), ppid: Number(match[2]), tool: match[3] };
    byPid.set(row.pid, row);
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  return { children, byPid };
}

function panePrograms(pid, inventory) {
  const found = [];
  const queue = inventory.byPid.has(pid) ? [inventory.byPid.get(pid)] : [];
  const seen = new Set();
  for (let i = 0; i < queue.length; i++) {
    const row = queue[i];
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    if (SUPPORTED.has(row.tool)) found.push(row);
    else queue.push(...(inventory.children.get(row.pid) || []));
  }
  return found;
}

function paneAgents(pid, inventory) {
  return panePrograms(pid, inventory).filter(row => AGENTS.has(row.tool));
}

function commandLine(pid) {
  return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, -1);
}

// Claude takes settings as JSON or a file path. A relative path is made
// absolute from the directory the conversation started in, because the process
// can move afterwards and a restore can start elsewhere.
async function savedSettings(value, program, cwd) {
  if (!value || value.trim().startsWith('{') || path.isAbsolute(value)) return value;
  // A conversation with no transcript yet has not moved.
  const session = await verifySession(program).catch(() => null);
  return path.resolve(session?.startCwd || cwd, value);
}

function claudeProfile(pid, fallback) {
  const environment = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  const entry = environment.find(value => value.startsWith('CLAUDE_CONFIG_DIR='));
  const directory = entry?.slice('CLAUDE_CONFIG_DIR='.length) || fallback;
  if (!path.isAbsolute(directory || '')) throw new Error('Claude profile directory is unavailable.');
  return { directory, explicit: Boolean(entry) };
}

async function captureLocal(core, options) {
  const before = await core.request('doc.get', { name: 'herdr-app' });
  const layout = before.value || { spaces: [] };
  const references = validateLayout(layout);
  const status = await core.request('server.status');
  const listed = await core.request('terminal.list', { all: true });
  const terminals = new Map(listed.terminals.map(terminal => [terminal.address, terminal]));
  const inventory = await (options.inventory || processInventory)();
  const at = Date.now();
  let reviewList;
  const toolOptions = {
    ...options.toolOptions,
    listReviews: () => reviewList ||= listReviews(options.toolOptions),
  };
  const programs = await Promise.all(references.map(async address => {
    const terminal = terminals.get(address);
    if (!terminal || terminal.state !== 'live') {
      return { terminal: address, state: 'unresolved', reason: 'Terminal is not live.' };
    }
    // The terminal's own process. It outlives a program started from its
    // shell, and changes when Herdr Core replaces a lost program.
    let root;
    try { root = { pid: terminal.pid, start: processStart(terminal.pid) }; } catch { /* it ended during capture */ }
    const recovery = root && options.stateDir ? readRecovery(options.stateDir, address, root) : null;
    const facts = { ...(root ? { root } : {}), ...(recovery ? { recovery } : {}) };
    const candidates = panePrograms(terminal.pid, inventory);
    if (candidates.length > 1) {
      return { terminal: address, state: 'unresolved', reason: 'More than one supported program shares this pane.', ...facts };
    }
    if (!candidates.length) {
      const row = inventory.byPid.get(terminal.foreground?.pid || terminal.pid);
      const shell = row && ['bash', 'sh', 'zsh', 'fish', 'dash', 'pwsh'].includes(row.tool)
        && !(inventory.children.get(row.pid) || []).length;
      return { terminal: address, state: shell ? 'shell' : 'unsupported',
        cwd: terminal.foreground?.cwd || terminal.cwd,
        reason: shell ? 'Recovery or idle shell.' : 'No supported program was identified.', ...facts };
    }
      const candidate = candidates[0];
    try {
      const start = processStart(candidate.pid);
      const cwd = fs.readlinkSync(`/proc/${candidate.pid}/cwd`);
      const profile = candidate.tool === 'claude' ? claudeProfile(candidate.pid, options.claudeConfigDir) : undefined;
      const identity = AGENTS.has(candidate.tool)
        ? readIdentity({ ...candidate, start }, { ...options, ...(profile ? { claudeConfigDir: profile.directory } : {}) })
        : await captureTool(commandLine(candidate.pid).filter(Boolean), cwd, toolOptions);
      const settings = candidate.tool === 'claude' && identity.state === 'exact'
        ? await savedSettings(claudeSettings(commandLine(candidate.pid)),
          { ...identity, profile: profile.directory }, cwd) : undefined;
      if (processStart(candidate.pid) !== start) throw new Error('Process changed during capture.');
      return { terminal: address, cwd, ...identity, ...(settings ? { settings } : {}), ...(root ? { root } : {}),
        ...(profile ? { profile: profile.directory, profileExplicit: profile.explicit } : {}),
        ...(['exact', 'tool'].includes(identity.state) ? { verified_at: at } : {}) };
    } catch (error) {
      return { terminal: address, state: 'unresolved',
        reason: `Process inspection failed: ${error.code || error.message}`, ...facts };
    }
  }));
  const after = await core.request('doc.get', { name: 'herdr-app' });
  if (before.version !== after.version) throw new Error('Layout changed during capture; snapshot not saved.');
  return {
    format: 1, host: options.host, boot: options.boot, at,
    core: { id: status.core.id, version: status.version },
    layout, programs,
    ended: listed.terminals.filter(terminal => terminal.state === 'finished').map(terminal => ({
      terminal: terminal.address, reason: terminal.reason, exitCode: terminal.exit_code,
    })),
  };
}

module.exports = { captureLocal, claudeProfile, paneAgents, panePrograms, processInventory, processStart };
