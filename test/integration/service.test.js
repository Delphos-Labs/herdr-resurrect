'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { CoreClient } = require('../../native/core');
const { executable } = require('../../native/config');
const { processStart } = require('../../native/capture');
const { duringFileEvent } = require('./helpers');
const effects = require('../support/side-effects');

test('a temporary recorder service does not own or stop the core it starts',
  { timeout: 30000 }, async t => {
    const root = effects.tempDir(t, 'hr-service-');
    const name = `herdr-resurrect-test-${randomUUID()}`;
    const session = `hr-${randomUUID().slice(0, 12)}`;
    const runtime = `/run/user/${process.getuid()}`;
    const config = {
      version: 1, hc: executable('hc'), session, intervalMs: 1000,
      stateDir: path.join(root, 'snapshots'), opencodeStateDir: path.join(root, 'agents'),
      claudeConfigDir: path.join(root, 'claude'),
    };
    fs.mkdirSync(config.stateDir);
    const configFile = path.join(root, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(HC_|HERDR_|TMUX)/.test(key)));
    Object.assign(env, {
      HC_SESSION: session, XDG_RUNTIME_DIR: runtime,
      XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
      XDG_STATE_HOME: path.join(root, 'state'),
    });
    let core;
    const systemctl = args => execFileSync('systemctl', ['--user', ...args], {
      env, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    // The recorder service starts a core under this test's own session name.
    effects.core(t, config.hc, env);
    effects.unit(t, `${name}.service`);
    effects.defer(t, () => core?.close());
    const properties = [
      `HC_SESSION=${session}`, `XDG_RUNTIME_DIR=${runtime}`,
      `XDG_CONFIG_HOME=${env.XDG_CONFIG_HOME}`, `XDG_STATE_HOME=${env.XDG_STATE_HOME}`,
      `XDG_DATA_HOME=${env.XDG_DATA_HOME}`, `PATH=${process.env.PATH}`,
    ];
    const healthFile = path.join(config.stateDir, 'health.json');
    await duringFileEvent(healthFile, async () => {
      execFileSync('systemd-run', [
        '--user', '--quiet', '--collect', '--service-type=exec', '--unit', name,
        '-p', 'UMask=0077', '-p', 'KillMode=control-group',
        ...properties.flatMap(value => ['--setenv', value]),
        process.execPath, path.resolve(__dirname, '../../bin/native-recorder.js'), '--config', configFile,
      ], { env, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
    }, () => Boolean(JSON.parse(fs.readFileSync(healthFile)).savedAt), 15000);
    const health = JSON.parse(fs.readFileSync(healthFile));
    core = new CoreClient({ binary: config.hc, env });
    const status = await core.request('server.status');
    const snapshot = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'last.json')));
    assert.equal(status.core.id, snapshot.core.id);
    const pid = status.pid;
    const start = processStart(pid);
    const recorderGroup = fs.readFileSync(`/proc/${health.pid}/cgroup`, 'utf8');
    const coreGroup = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8');
    assert.ok(recorderGroup.includes(name));
    assert.ok(!coreGroup.includes(name), 'Stopping the recorder must not kill the core or its holders.');
    systemctl(['stop', `${name}.service`]);
    assert.equal(processStart(pid), start, 'The same core process must survive recorder service stop.');
    assert.equal((await core.request('server.status')).pid, pid);
  });
