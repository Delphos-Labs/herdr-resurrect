'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { privateDirectory, readJson, atomicJson } = require('./store');

// Herdr Core reruns the shell hook each time a kept terminal loses its program.
// A program that takes its terminal down again and again would otherwise
// relaunch for ever.
const ATTEMPT_LIMIT = 3;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

function recoveryPaths(stateDir, terminal) {
  if (!/^t[0-9][a-z0-9]*$/.test(terminal || '')) throw new Error('Invalid local terminal identity.');
  const directory = path.join(stateDir, 'recovery');
  return { directory, name: `${terminal}.json`, exitFile: path.join(directory, `${terminal}.exit`) };
}

// Records one automatic launch before it starts. The record names the process
// that replaces the lost program, so a later capture can tell this recovery
// from an older one in the same terminal. `verified` is the terminal process
// under which a capture last saw the saved program running. A launch that
// reached that state worked, so it and the launches before it do not count.
function beginAttempt(stateDir, attempt, { now = Date.now(), verified } = {}) {
  const target = recoveryPaths(stateDir, attempt.terminal);
  privateDirectory(target.directory);
  let previous = null;
  try { previous = readJson(path.join(target.directory, target.name)); } catch { /* a damaged record counts as none */ }
  let recent = previous?.version === 1 && previous.coreId === attempt.coreId && Array.isArray(previous.attempts)
    ? previous.attempts.filter(item => Number.isFinite(item?.at) && item.at <= now && now - item.at < ATTEMPT_WINDOW_MS) : [];
  const healthy = recent.findLastIndex(item => verified && item.pid === verified.pid && item.start === verified.start);
  recent = recent.slice(healthy + 1);
  const limited = recent.length >= ATTEMPT_LIMIT;
  fs.rmSync(target.exitFile, { force: true });
  atomicJson(target.directory, target.name, {
    version: 1, ...attempt, at: now,
    attempts: limited ? recent : [...recent, { at: now, pid: attempt.pid, start: attempt.start }],
  });
  if (limited) {
    throw new Error(`${ATTEMPT_LIMIT} automatic restarts failed within ${ATTEMPT_WINDOW_MS / 60000} minutes; stopped retrying.`);
  }
  return target;
}

function failAttempt(stateDir, attempt, message) {
  const target = recoveryPaths(stateDir, attempt.terminal);
  privateDirectory(target.directory);
  let previous = null;
  try { previous = readJson(path.join(target.directory, target.name)); } catch { /* replace a damaged record */ }
  const same = previous?.version === 1 && previous.pid === attempt.pid && previous.start === attempt.start;
  atomicJson(target.directory, target.name, {
    version: 1, at: Date.now(), attempts: [], ...(same ? previous : attempt), error: message,
  });
}

// The recovery result for the process that now owns a terminal, or null when
// that process did not come from an automatic recovery.
function readRecovery(stateDir, terminal, root) {
  let target;
  let record;
  try {
    target = recoveryPaths(stateDir, terminal);
    record = readJson(path.join(target.directory, target.name));
  } catch { return null; }
  if (record?.version !== 1 || !root || record.pid !== root.pid || record.start !== root.start) return null;
  const result = { at: record.at, ...(record.error ? { error: record.error } : {}) };
  try {
    const [pid, code] = fs.readFileSync(target.exitFile, 'utf8').trim().split(/\s+/).map(Number);
    if (pid === root.pid && Number.isInteger(code)) {
      result.exit = code;
      result.exitAt = Math.floor(fs.statSync(target.exitFile).mtimeMs);
    }
  } catch { /* the launched program is still running, or never started */ }
  return result;
}

module.exports = { beginAttempt, failAttempt, readRecovery, recoveryPaths, ATTEMPT_LIMIT, ATTEMPT_WINDOW_MS };
