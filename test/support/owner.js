'use strict';

// Test fixture: run a script in a separate process that registers resources and
// never reaches its after hooks, then report what it registered.

const { spawn } = require('node:child_process');

async function owner(script) {
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise((resolve, reject) => {
    let text = '';
    child.stdout.on('data', chunk => {
      text += chunk;
      if (text.includes('\n')) resolve(text.split('\n')[0]);
    });
    child.on('exit', code => reject(new Error(`Owner exited early with ${code}.`)));
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  return { child, exited, ...JSON.parse(line) };
}

async function until(check, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

module.exports = { owner, until };
