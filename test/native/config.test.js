'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { coreEnv } = require('../../native/config');

test('a control command cannot inherit a different terminal or socket binding', () => {
  const env = {
    HC_SESSION: 'other', HC_TERMINAL_ID: 't9', HC_TERMINAL_SOCKET: '/other.sock',
    HC_SOCKET: '/caller-override.sock', HC_SCOPE: 'other', PATH: '/bin',
  };
  const result = coreEnv({ session: 'managed' }, env);
  assert.deepEqual(result, { HC_SESSION: 'managed', PATH: '/bin' });
  assert.equal(coreEnv({ session: 'managed', socket: '/configured.sock' }, env).HC_SOCKET, '/configured.sock');
  assert.equal(env.HC_SESSION, 'other');
});

test('restore uses the core terminal shell from the configuration, resolved on PATH', () => {
  const { terminalShell, validateConfig } = require('../../native/config');
  const base = { version: 1, stateDir: '/s', opencodeStateDir: '/a', claudeConfigDir: '/c', hc: '/hc',
    session: 'default', intervalMs: 60000 };
  assert.equal(terminalShell({ ...base, shell: ['/usr/bin/fish', '-l'] }), '/usr/bin/fish');
  assert.equal(terminalShell({ ...base, shell: ['sh'] }, { PATH: '/bin' }), '/bin/sh');
  assert.equal(terminalShell(base), null, 'older configurations fall back to the account shell');
  assert.equal(terminalShell({ ...base, shell: ['no-such-shell-x'] }, { PATH: '/bin' }), null);
  assert.doesNotThrow(() => validateConfig({ ...base, shell: ['fish'] }));
  assert.throws(() => validateConfig({ ...base, shell: [] }), /shell/);
  assert.throws(() => validateConfig({ ...base, shell: 'fish' }), /shell/);
});
