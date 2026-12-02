'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { processStart } = require('./process');

const SESSION_ID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function configDirectory() {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

function readAgyIdentity(processInfo, { agyConfigDir = configDirectory(), procRoot = '/proc' } = {}) {
  const { pid, start } = processInfo;
  if (!Number.isInteger(pid) || pid <= 0 || !start
    || processStart(pid, procRoot) !== String(start)) {
    return { state: 'unresolved', reason: 'Missing or stale Antigravity process-lifetime evidence.' };
  }
  const directory = path.join(procRoot, `${pid}`);
  const presence = path.join(agyConfigDir, 'presence');
  const locks = new Map();
  for (const fd of fs.readdirSync(path.join(directory, 'fd'))) {
    let file;
    try { file = fs.readlinkSync(path.join(directory, 'fd', fd)); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (path.dirname(file) !== presence || !file.endsWith('.lock')) continue;
    const session = path.basename(file, '.lock');
    if (!SESSION_ID.test(session)) continue;
    const infoFile = path.join(directory, 'fdinfo', fd);
    let info;
    let stat;
    try {
      info = fs.readFileSync(infoFile, 'utf8');
      stat = fs.lstatSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const lock = new RegExp(`^lock:\\s+\\d+:\\s+FLOCK\\s+ADVISORY\\s+WRITE\\s+${pid}\\s+`
      + '[a-f0-9]+:[a-f0-9]+:(\\d+)\\s+0\\s+EOF$', 'm').exec(info);
    if (!lock || lock[1] !== String(stat.ino) || !stat.isFile()
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) continue;
    locks.set(session, { infoFile, info });
  }
  if (locks.size !== 1) {
    return { state: 'unresolved', reason: 'No unique process-held Antigravity conversation lock.' };
  }
  const [session, lock] = [...locks][0];
  if (processStart(pid, procRoot) !== String(start) || fs.readFileSync(lock.infoFile, 'utf8') !== lock.info) {
    return { state: 'unresolved', reason: 'Antigravity conversation changed during capture.' };
  }
  return { state: 'exact', tool: 'agy', session, evidence: 'process-held-conversation-lock' };
}

function verifyAgySession(session, directory = configDirectory()) {
  let db;
  try {
    const file = path.join(directory, 'conversations', `${session}.db`);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !stat.size
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      throw new Error('Not a nonempty conversation database owned by this user.');
    }
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('SELECT cascade_id, trajectory_id FROM trajectory_meta').all();
    if (rows.length !== 1 || rows[0].cascade_id !== session
      || typeof rows[0].trajectory_id !== 'string' || !rows[0].trajectory_id) {
      throw new Error('Conversation database identity does not match.');
    }
    return { id: session, trajectory: rows[0].trajectory_id };
  } catch (error) {
    throw new Error(`Cannot confirm the saved Antigravity conversation: ${error.code || error.message}`);
  } finally {
    db?.close();
  }
}

module.exports = { SESSION_ID, readAgyIdentity, verifyAgySession };
