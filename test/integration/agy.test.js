'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { isolatedCore, duringFileEvent } = require('./helpers');
const { layout } = require('../native/fixtures');
const { captureLocal } = require('../../native/capture');
const { restore } = require('../../native/restore');
const { verifySession } = require('../../native/sessions');
const { SnapshotStore, assertRecovered } = require('../../native/store');

test('kernel-held agy identities survive process loss without mixing same-directory conversations',
  { timeout: 30000 }, async t => {
    const core = isolatedCore(t);
    const config = path.join(core.root, 'agy');
    const ready = path.join(core.root, 'ready');
    const bin = path.join(core.root, 'bin');
    for (const folder of [bin, ready, path.join(config, 'presence'), path.join(config, 'conversations')]) {
      fs.mkdirSync(folder, { recursive: true });
    }
    const sessions = ['12345678-1234-1234-1234-123456789abc', '87654321-4321-4321-4321-cba987654321'];
    for (const session of sessions) {
      const db = new DatabaseSync(path.join(config, 'conversations', `${session}.db`));
      db.exec('CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)');
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(session, `trajectory-${session}`);
      db.close();
    }
    const executable = path.join(bin, 'agy');
    fs.writeFileSync(executable, '#!/bin/sh\n'
      + '[ "$#" = 2 ] && [ "$1" = --conversation ] || exit 2\n'
      + 'exec flock --no-fork "$AGY_TEST_CONFIG/presence/$2.lock" "$AGY_TEST_NODE" "$AGY_TEST_FIXTURE" "$2"\n',
    { mode: 0o700 });
    const env = {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      AGY_TEST_CONFIG: config, AGY_TEST_READY: ready, AGY_TEST_NODE: process.execPath,
      AGY_TEST_FIXTURE: path.resolve(__dirname, '../fixtures/agy.js'),
    };
    const terminals = [];
    for (const session of sessions) {
      const terminal = await duringFileEvent(path.join(ready, session), () => core.client.request('terminal.run', {
        argv: [executable, '--conversation', session], cwd: core.root, env,
        no_parent: true, no_notify: true, outlive_parent: true,
      }));
      terminals.push(terminal.address);
    }
    await core.client.request('doc.set', { name: 'herdr-app', version: 0, value: layout(terminals) });
    const options = { host: 'test-host', boot: 'test-boot', agyConfigDir: config };
    const saved = await captureLocal(core.client, options);
    assert.deepEqual(saved.programs.map(p => [p.tool, p.state, p.session]),
      sessions.map(session => ['agy', 'exact', session]));
    const stateDir = path.join(core.root, 'snapshots');
    new SnapshotStore(stateDir).save(saved);
    for (const terminal of terminals) await core.client.request('terminal.kill', { terminal });
    for (const session of sessions) fs.unlinkSync(path.join(ready, session));
    const restoreOptions = {
      stateDir, host: options.host, env,
      verifySession: program => verifySession(program, { agyConfigDir: config }),
    };
    const result = await duringFileEvent(path.join(ready, sessions[0]), () =>
      duringFileEvent(path.join(ready, sessions[1]), () => restore(core.client, saved, restoreOptions)));
    assert.equal(result.started, 2);
    const recovered = await captureLocal(core.client, options);
    assertRecovered(saved, recovered);
    assert.deepEqual(recovered.programs.map(p => p.session), sessions);
    assert.equal((await restore(core.client, saved, restoreOptions)).started, 0);
  });
