#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { CoreClient } = require('../native/core');
const { readConfig, hostOptions, executable } = require('../native/config');
const { SnapshotStore } = require('../native/store');
const { beginAttempt, failAttempt } = require('../native/recovery');
const { processStart } = require('../native/capture');
const { verifySession, launchDirectory, existingDirectory } = require('../native/sessions');
const { resumeArgv, launchFor, throughLoginShell } = require('../native/identity');
const { toolArgv } = require('../native/tools');

function execute(argv, env = process.env) {
  if (typeof process.execve !== 'function') throw new Error('The shell hook needs Node 22.15 or newer.');
  const file = executable(argv[0], env);
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.stdin.pause();
  fs.writeSync(1, '\x1b]7501;{"status":"idle"}\x07');
  process.execve(file, argv, env);
}

// The wrapped shell, kept so any failure still opens a usable terminal.
let fallback = null;

async function main() {
  const { values, positionals: original } = parseArgs({
    options: { config: { type: 'string' } }, allowPositionals: true,
  });
  if (!original.length) throw new Error('The original shell command is required after --.');
  fallback = original;
  const config = readConfig(values.config);
  if ((process.env.HC_SESSION || 'default') !== config.session) return execute(original);
  const options = hostOptions(config);
  const terminal = process.env.HC_TERMINAL_ID;
  if (!terminal || !/^t[0-9][a-z0-9]*$/.test(terminal)) return execute(original);
  const saved = new SnapshotStore(config.stateDir).load();
  const program = saved?.programs.find(item => item.terminal === terminal);
  // Herdr Core starts this hook for a new terminal and for a kept terminal
  // that lost its program. Only a terminal with a saved program was lost.
  if (!program || (program.state === 'shell' && !program.observed)) return execute(original);
  if (!process.env.HC_TERMINAL_SOCKET) throw new Error('The parent terminal did not provide its core socket.');
  const core = new CoreClient({ socket: process.env.HC_TERMINAL_SOCKET });
  let hello;
  try { hello = await core.request('hello'); } finally { core.close(); }
  if (hello.core.id !== saved.core?.id || saved.host !== options.host) {
    process.stderr.write('Herdr recovery: core identity changed; saved commands were not resumed.\n');
    return execute(original);
  }
  const name = program.tool || 'the saved program';
  const inSavedFolder = () => {
    const folder = existingDirectory(program.cwd);
    if (folder) process.chdir(folder);
  };
  if (!['exact', 'tool'].includes(program.state)) {
    process.stderr.write(`Herdr recovery: ${name} cannot be restored automatically. ${program.reason || ''}\n`
      + 'This shell is in its saved folder.\n');
    inSavedFolder();
    return execute(original);
  }
  const attempt = {
    terminal, host: options.host, coreId: hello.core.id, pid: process.pid, start: processStart(process.pid),
    tool: program.tool, ...(program.session ? { session: program.session } : {}),
  };
  let launch;
  try {
    const record = beginAttempt(config.stateDir, attempt, { verified: program.root });
    const { argv, env } = launchFor(program, program.state === 'exact' ? resumeArgv(program) : toolArgv(program),
      { ...process.env });
    const session = program.state === 'exact' ? await verifySession(program, { env }) : undefined;
    const cwd = launchDirectory(program, session);
    if (!cwd) throw new Error('No saved working directory exists.');
    // Start it through this terminal's own shell, so its configuration loads.
    let shell = null;
    try { shell = executable(original[0], env); } catch { /* run without a login shell */ }
    launch = { cwd, argv: ['/bin/sh', path.join(__dirname, 'native-resume.sh'), record.exitFile, name,
      String(original.length), ...original, ...(shell ? throughLoginShell(argv, shell, env) : argv)] };
  } catch (error) {
    try { failAttempt(config.stateDir, attempt, error.message); } catch { /* the terminal message below still shows it */ }
    process.stderr.write(`Herdr recovery could not restart ${name}: ${error.message}\n`
      + 'Its saved target is kept. This shell is in its saved folder.\n');
    inSavedFolder();
    return execute(original);
  }
  process.chdir(launch.cwd);
  // The argv already sets the program's profile. The shell that follows the
  // program keeps this terminal's own environment.
  execute(launch.argv);
}

main().catch(error => {
  process.stderr.write(`Herdr recovery shell failed: ${error.message}\n`);
  const shell = fallback;
  fallback = null;
  if (shell) {
    process.stderr.write('Opening the shell without recovery.\n');
    try { return execute(shell); } catch (failure) {
      process.stderr.write(`Herdr recovery could not start the shell: ${failure.message}\n`);
    }
  }
  process.exitCode = 1;
});
