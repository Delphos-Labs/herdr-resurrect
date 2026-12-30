'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { planInstall, applyInstall, uninstall, shellPatch, serviceUnit, install } = require('../../native/install');
const { readConfig } = require('../../native/config');
const { tempDir } = require('../support/side-effects');

function home(t) {
  const directory = tempDir(t, 'hr-install-');
  return directory;
}

test('core shell edits preserve unrelated values and comments and reject a second recovery engine', () => {
  const before = '# keep this comment\nshell = ["fish"] # personal shell\nnotes = false\n[other]\na = "value"\n';
  const result = shellPatch(before, ['/node', '/hook', '--config', '/config'], ['/bin/sh']);
  assert.deepEqual(result.original, ['fish']);
  assert.ok(result.content.includes('# keep this comment'));
  assert.ok(result.content.includes('# personal shell'));
  assert.ok(result.content.includes('notes = false\n[other]\na = "value"'));
  assert.throws(() => shellPatch('shell = [\n "fish"\n]\n', ['/hook'], ['/bin/sh']), /single-line/);
  assert.throws(() => shellPatch('shell = ["herdr-wake","shell"]\n', ['/hook'], ['/bin/sh']), /Do not nest/);
});

test('installation planning changes no files and staged application preserves CLI preferences', t => {
  const directory = home(t);
  const configHome = path.join(directory, '.config');
  fs.mkdirSync(path.join(configHome, 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(configHome, 'herdr-core'), { recursive: true });
  fs.writeFileSync(path.join(configHome, 'opencode/cli.json'), '{"plugins":["existing"],"theme":"keep"}\n');
  fs.writeFileSync(path.join(configHome, 'herdr-core/config.toml'), '# keep\nshell = ["fish"]\nnotes = false\n');
  const options = {
    home: directory, configHome, stateHome: path.join(directory, 'state'),
    dataHome: path.join(directory, 'data'), shell: ['/bin/sh'],
  };
  const plan = planInstall(options);
  assert.equal(fs.existsSync(plan.prefix), false);
  assert.equal(fs.readFileSync(path.join(configHome, 'opencode/cli.json'), 'utf8'),
    '{"plugins":["existing"],"theme":"keep"}\n');
  const installed = applyInstall(plan);
  assert.equal(installed.activated, false);
  const cli = JSON.parse(fs.readFileSync(path.join(configHome, 'opencode/cli.json')));
  assert.deepEqual(cli.plugins, ['existing', path.join(plan.prefix, 'integrations/opencode')]);
  assert.equal(cli.theme, 'keep');
  assert.ok(fs.readFileSync(path.join(configHome, 'herdr-core/config.toml'), 'utf8').includes('notes = false'));
  const config = readConfig(plan.configFile);
  assert.equal(config.intervalMs, 60000);
  assert.equal(config.stateDir, path.join(directory, 'state/herdr-resurrect/snapshots'));
  assert.ok(fs.existsSync(path.join(plan.prefix, 'node_modules/proper-lockfile/index.js')));
  const result = execFileSync('systemd-analyze', ['--user', 'verify', plan.unitFile], { encoding: 'utf8' });
  assert.equal(result.trim(), '');
  assert.throws(() => applyInstall(plan), /destination is not empty/);
});

test('changed configuration and edited installation plans cannot be applied', t => {
  const directory = home(t);
  const options = {
    home: directory, configHome: path.join(directory, 'config'),
    stateHome: path.join(directory, 'state'), dataHome: path.join(directory, 'data'),
  };
  const plan = planInstall(options);
  const changed = structuredClone(plan);
  changed.commands = [['/bin/sh', '-c', 'unapproved command']];
  assert.throws(() => applyInstall(changed), /plan changed/);
  fs.mkdirSync(path.dirname(plan.configFile), { recursive: true });
  fs.writeFileSync(plan.configFile, '{"user":"changed"}');
  assert.throws(() => applyInstall(plan), /plan changed|configuration is stale/);
  assert.equal(fs.existsSync(plan.prefix), false);
});

function installedHome(t, { core = '# keep\nshell = ["fish"]\n' } = {}) {
  const directory = home(t);
  const configHome = path.join(directory, '.config');
  fs.mkdirSync(path.join(configHome, 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(configHome, 'herdr-core'), { recursive: true });
  const cli = '{"plugins":["existing"]}\n';
  fs.writeFileSync(path.join(configHome, 'opencode/cli.json'), cli);
  if (core !== null) fs.writeFileSync(path.join(configHome, 'herdr-core/config.toml'), core);
  const plan = planInstall({ home: directory, configHome, stateHome: path.join(directory, 'state'),
    dataHome: path.join(directory, 'data'), shell: ['/bin/sh'] });
  applyInstall(plan);
  return { plan, configHome, cli, core };
}

test('the core shell starts the gateway through /bin/sh so a missing Node still opens the shell', t => {
  const { plan, configHome } = installedHome(t);
  const text = fs.readFileSync(path.join(configHome, 'herdr-core/config.toml'), 'utf8');
  const shell = JSON.parse(text.match(/^shell = (.*)$/m)[1]);
  assert.deepEqual(shell.slice(0, 2), ['/bin/sh', path.join(plan.prefix, 'bin/native-shell.sh')]);
  assert.deepEqual(shell.slice(-2), ['--', 'fish']);
  assert.ok(fs.existsSync(path.join(plan.prefix, 'bin/native-shell.sh')));
});

test('uninstall restores every file exactly and removes the installation', t => {
  const { plan, configHome, cli, core } = installedHome(t);
  const calls = [];
  const realHome = os.userInfo().homedir;
  const homedir = t.mock.method(os, 'userInfo', () => ({ homedir: path.dirname(plan.home), username: 'test' }));
  const result = uninstall(plan.prefix, { run: (...args) => calls.push(args) });
  homedir.mock.restore();
  assert.notEqual(realHome, path.dirname(plan.home));
  assert.equal(result.uninstalled, true);
  assert.equal(fs.readFileSync(path.join(configHome, 'opencode/cli.json'), 'utf8'), cli);
  assert.equal(fs.readFileSync(path.join(configHome, 'herdr-core/config.toml'), 'utf8'), core);
  assert.equal(fs.existsSync(plan.configFile), false);
  assert.equal(fs.existsSync(plan.unitFile), false);
  assert.equal(fs.existsSync(plan.prefix), false);
  assert.deepEqual(calls.map(([command, args]) => [command, ...args]), [
    ['systemctl', '--user', 'disable', '--now', 'herdr-resurrect.path'],
    ['systemctl', '--user', 'disable', '--now', 'herdr-resurrect.service'],
    ['systemctl', '--user', 'daemon-reload'],
  ]);
  assert.equal(fs.existsSync(plan.pathFile), false);
});

// A person tunes Herdr Core in the same file, above or below the shell line.
for (const [name, before, after] of [
  ['with a shell line', '# keep\nshell = ["fish"] # mine\nnotes = false\n',
    '# keep\nshell = ["fish"] # mine\nnotes = true\ndraft_wait = 90\n'],
  ['without a shell line', 'notes = false\n', 'notes = true\ndraft_wait = 90\n'],
  ['that did not exist', null, 'draft_wait = 90\n'],
]) {
  const edit = core => {
    const text = fs.readFileSync(core, 'utf8').replace('notes = false\n', 'notes = true\n') + 'draft_wait = 90\n';
    fs.writeFileSync(core, text);
    return text;
  };

  test(`an upgrade keeps the lines added to a core config ${name}`, t => {
    const { plan, configHome } = installedHome(t, { core: before });
    const core = path.join(configHome, 'herdr-core/config.toml');
    const edited = edit(core);
    fs.appendFileSync(path.join(plan.prefix, 'package.json'), '\n');
    assert.equal(install({ ...plan.options, run: () => {} }).changed, true);
    assert.equal(fs.readFileSync(core, 'utf8'), edited);
    uninstall(plan.prefix, { run: () => {} });
    assert.equal(fs.readFileSync(core, 'utf8'), after, 'the new installation saved the edited file');
  });

  test(`a removal keeps the lines added to a core config ${name}`, t => {
    const { plan, configHome } = installedHome(t, { core: before });
    const core = path.join(configHome, 'herdr-core/config.toml');
    edit(core);
    uninstall(plan.prefix, { run: () => {} });
    assert.equal(fs.readFileSync(core, 'utf8'), after);
    assert.equal(fs.existsSync(plan.prefix), false);
  });
}

for (const [name, change] of [
  ['another program', text => text.replace('"fish"', '"bash"')],
  ['another gateway', text => text.replace('"auto"', '"/node"')],
  ['a new comment', text => text.replace(/^(shell = .*)$/m, '$1 # mine')],
  ['no shell line', text => text.replace(/^shell = .*\n/m, '')],
  ['the line moved into a table', text => text.replace(/^(shell = .*\n)/m, '[other]\n$1')],
]) {
  test(`an upgrade and a removal refuse a core config with ${name}`, t => {
    const { plan, configHome } = installedHome(t);
    const core = path.join(configHome, 'herdr-core/config.toml');
    const installed = fs.readFileSync(core, 'utf8');
    const edited = change(installed) + 'draft_wait = 90\n';
    assert.notEqual(edited, installed + 'draft_wait = 90\n', 'the shell setting changed');
    fs.writeFileSync(core, edited);
    fs.appendFileSync(path.join(plan.prefix, 'package.json'), '\n');
    assert.throws(() => install({ ...plan.options, run: () => {} }), /changed after installation/);
    assert.throws(() => uninstall(plan.prefix, { run: () => {} }), /changed after installation/);
    assert.equal(fs.readFileSync(core, 'utf8'), edited);
    assert.ok(fs.existsSync(plan.prefix));
  });
}

// A line of a nested array starts like a table header.
for (const [name, core] of [['with a shell line', 'shell = ["fish"]\n'], ['without a shell line', '']]) {
  test(`an upgrade and a removal accept a nested array above the shell line of a core config ${name}`, t => {
    const { plan, configHome } = installedHome(t, { core });
    const file = path.join(configHome, 'herdr-core/config.toml');
    const added = 'extra = [\n  [1],\n]\n';
    const edited = added + fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, edited);
    fs.appendFileSync(path.join(plan.prefix, 'package.json'), '\n');
    assert.equal(install({ ...plan.options, run: () => {} }).changed, true);
    // An installation puts a shell line that did not exist at the top.
    assert.equal(fs.readFileSync(file, 'utf8'), core ? edited : edited.slice(added.length) + added);
    uninstall(plan.prefix, { run: () => {} });
    assert.equal(fs.readFileSync(file, 'utf8'), added + core);
  });
}

test('a removal refuses a changed shell line beside text that looks like one', t => {
  const { plan, configHome } = installedHome(t, { core: 'text = """\nshell = 1\nshell = 2\n"""\n' });
  const file = path.join(configHome, 'herdr-core/config.toml');
  const [shell, ...rest] = fs.readFileSync(file, 'utf8').split('\n');
  const edited = rest.join('\n') + shell + ' # mine';
  fs.writeFileSync(file, edited);
  assert.throws(() => uninstall(plan.prefix, { run: () => {} }), /changed after installation/);
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
});

test('a removal reports a core config that is not valid TOML', t => {
  const { plan, configHome } = installedHome(t);
  const file = path.join(configHome, 'herdr-core/config.toml');
  fs.appendFileSync(file, 'draft_wait =\n');
  const edited = fs.readFileSync(file, 'utf8');
  assert.throws(() => uninstall(plan.prefix, { run: () => {} }), /config\.toml is not valid TOML[\s\S]*Nothing was changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
});

test('an upgrade and a removal keep a byte order mark out of the middle of the core config', t => {
  const { plan, configHome } = installedHome(t, { core: '\uFEFFshell = ["fish"]\n' });
  const file = path.join(configHome, 'herdr-core/config.toml');
  fs.writeFileSync(file, 'draft_wait = 90\n' + fs.readFileSync(file, 'utf8'));
  fs.appendFileSync(path.join(plan.prefix, 'package.json'), '\n');
  assert.equal(install({ ...plan.options, run: () => {} }).changed, true);
  uninstall(plan.prefix, { run: () => {} });
  assert.equal(fs.readFileSync(file, 'utf8'), 'draft_wait = 90\nshell = ["fish"]\n');
});

test('an upgrade keeps a byte order mark that was added to a core config without a shell line', t => {
  const { plan, configHome } = installedHome(t, { core: '' });
  const file = path.join(configHome, 'herdr-core/config.toml');
  fs.writeFileSync(file, '\uFEFF# mine\n' + fs.readFileSync(file, 'utf8'));
  fs.appendFileSync(path.join(plan.prefix, 'package.json'), '\n');
  assert.equal(install({ ...plan.options, run: () => {} }).changed, true);
  assert.ok(fs.readFileSync(file, 'utf8').startsWith('\uFEFFshell = '));
  uninstall(plan.prefix, { run: () => {} });
  assert.equal(fs.readFileSync(file, 'utf8'), '\uFEFF# mine\n');
});

test('a removal writes nothing over a file saved while the services stop', t => {
  const { plan, configHome } = installedHome(t);
  const file = path.join(configHome, 'herdr-core/config.toml');
  fs.appendFileSync(file, 'draft_wait = 90\n');
  t.mock.method(os, 'userInfo', () => ({ homedir: path.dirname(plan.home), username: 'test' }));
  const saved = fs.readFileSync(file, 'utf8') + 'notes = false\n';
  const config = fs.readFileSync(plan.configFile, 'utf8');
  const calls = [];
  const run = (command, args) => { calls.push(args.join(' ')); fs.writeFileSync(file, saved); };
  assert.throws(() => uninstall(plan.prefix, { run }), /changed during removal/);
  assert.equal(calls.at(-1), '--user enable --now herdr-resurrect.path', 'recovery is on again');
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  assert.equal(fs.readFileSync(plan.configFile, 'utf8'), config);
  assert.ok(fs.existsSync(plan.prefix));
});

test('a removal restores a shell line from a CRLF core config as valid TOML', t => {
  const { plan, configHome } = installedHome(t, { core: 'shell = ["fish"]\r\nnotes = false\r\n' });
  const file = path.join(configHome, 'herdr-core/config.toml');
  const [shell, ...rest] = fs.readFileSync(file, 'utf8').split('\n');
  fs.writeFileSync(file, rest.join('\n') + shell);
  uninstall(plan.prefix, { run: () => {} });
  assert.equal(fs.readFileSync(file, 'utf8'), 'notes = false\r\nshell = ["fish"]');
});

test('a removal turns recovery on again when a file cannot be read again', t => {
  const { plan, configHome } = installedHome(t);
  const file = path.join(configHome, 'herdr-core/config.toml');
  t.mock.method(os, 'userInfo', () => ({ homedir: path.dirname(plan.home), username: 'test' }));
  const calls = [];
  const run = (command, args) => {
    calls.push(args.join(' '));
    fs.rmSync(file, { force: true });
    fs.symlinkSync(plan.configFile, file);
  };
  assert.throws(() => uninstall(plan.prefix, { run }), /changed during removal/);
  assert.equal(calls.at(-1), '--user enable --now herdr-resurrect.path');
  assert.ok(fs.existsSync(plan.prefix));
});

test('service commands escape systemd expansion and do not save credentials', () => {
  const unit = serviceUnit({
    node: '/node', prefix: '/home/u/a%hb/$name', configFile: '/config', home: '/home/u',
    env: { PATH: '/usr/bin', LANG: 'en_US.UTF-8' },
  });
  assert.ok(unit.includes('a%%hb/$$name'));
  assert.ok(unit.includes('Restart=on-failure'));
  assert.ok(unit.includes('KillMode=control-group'));
  assert.ok(!unit.includes('ANTHROPIC') && !unit.includes('TOKEN'));
});

test('a machine without Herdr Core yet still installs, and the recorder waits for hc', t => {
  const directory = home(t);
  const plan = planInstall({ home: directory, configHome: path.join(directory, 'config'),
    stateHome: path.join(directory, 'state'), dataHome: path.join(directory, 'data'), shell: ['/bin/sh'],
    env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` } });
  const hc = path.join(directory, '.local/bin/hc');
  assert.equal(plan.options.hc, hc);
  const unit = plan.files.find(file => file.path === plan.unitFile).content;
  const pathUnit = plan.files.find(file => file.path === plan.pathFile).content;
  assert.ok(unit.includes(`ConditionPathExists=${hc}`));
  assert.ok(!unit.includes('[Install]'), 'only the path unit starts the recorder');
  assert.ok(pathUnit.includes(`PathExists=${hc}`) && pathUnit.includes('WantedBy=default.target'));
  assert.deepEqual(plan.commands.at(-1), ['systemctl', '--user', 'enable', '--now', 'herdr-resurrect.path']);
  applyInstall(plan);
  assert.equal(execFileSync('systemd-analyze', ['--user', 'verify', plan.unitFile, plan.pathFile], { encoding: 'utf8' }).trim(), '');
});

test('the installation names no versioned Node path, so a toolchain upgrade cannot strand it', t => {
  const { plan, configHome } = installedHome(t);
  const shell = JSON.parse(fs.readFileSync(path.join(configHome, 'herdr-core/config.toml'), 'utf8').match(/^shell = (.*)$/m)[1]);
  assert.equal(shell[2], 'auto');
  const unit = fs.readFileSync(plan.unitFile, 'utf8');
  assert.match(unit, /ExecStart="\/bin\/sh" "[^"]*native-shell\.sh" "auto" "[^"]*native-recorder\.js"/);
  assert.ok(!/installs\/node\/[0-9]/.test(unit.split('\n').find(line => line.startsWith('ExecStart'))));
});

test('install is idempotent and replaces an installation that differs from this package', t => {
  const { plan, configHome } = installedHome(t);
  const options = { home: plan.home, configHome, stateHome: plan.options.stateHome,
    dataHome: plan.options.dataHome, shell: ['/bin/sh'] };
  const run = () => {};
  assert.deepEqual(install({ ...options, run }), { installed: true, changed: false, prefix: plan.prefix });
  fs.appendFileSync(path.join(plan.prefix, 'native/restore.js'), '// older release\n');
  const upgraded = install({ ...options, run });
  assert.equal(upgraded.changed, true);
  assert.ok(!fs.readFileSync(path.join(plan.prefix, 'native/restore.js'), 'utf8').includes('older release'));
  const shell = fs.readFileSync(path.join(configHome, 'herdr-core/config.toml'), 'utf8');
  assert.equal((shell.match(/native-shell\.sh/g) || []).length, 1, 'the gateway is not nested');
});

test('uninstall never touches the real user manager for an installation in another home', t => {
  const { plan } = installedHome(t);
  const manifest = path.join(plan.prefix, '.installation/manifest.json');
  const record = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.ok(!record.unitFile.startsWith(os.userInfo().homedir + path.sep));
  const calls = [];
  uninstall(plan.prefix, { run: (...args) => calls.push(args) });
  assert.deepEqual(calls, []);
});

test('the recorder configuration names the core terminal shell, which restore starts programs through', t => {
  const { plan } = installedHome(t);
  assert.deepEqual(readConfig(plan.configFile).shell, ['fish']);
});

// OpenCode rewrites its preferences file: key order, entries and the last
// newline all change. That stopped every upgrade on one machine.
const rewritten = plan => JSON.stringify({
  plugins: ['other', path.join(plan.prefix, 'integrations/opencode')], session: { sidebar: 'hide' },
}, null, 2);

test('uninstall takes only the tracker out of CLI preferences that another program rewrote', t => {
  const { plan, configHome, core } = installedHome(t);
  const cli = path.join(configHome, 'opencode/cli.json');
  fs.writeFileSync(cli, rewritten(plan));
  uninstall(plan.prefix, { run: () => {} });
  assert.equal(fs.readFileSync(cli, 'utf8'), JSON.stringify({ plugins: ['other'], session: { sidebar: 'hide' } }, null, 2));
  assert.equal(fs.readFileSync(path.join(configHome, 'herdr-core/config.toml'), 'utf8'), core);
  assert.equal(fs.existsSync(plan.prefix), false);
});

test('an upgrade succeeds after another program rewrote the CLI preferences', t => {
  const { plan, configHome } = installedHome(t);
  const cli = path.join(configHome, 'opencode/cli.json');
  fs.writeFileSync(cli, rewritten(plan));
  fs.appendFileSync(path.join(plan.prefix, 'package.json'), '\n');
  const result = install({ ...plan.options, run: () => {} });
  assert.equal(result.changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(cli, 'utf8')),
    { plugins: ['other', path.join(plan.prefix, 'integrations/opencode')], session: { sidebar: 'hide' } });
});

test('uninstall changes nothing when the changed CLI preferences cannot be read', t => {
  const { plan, configHome } = installedHome(t);
  const cli = path.join(configHome, 'opencode/cli.json');
  fs.writeFileSync(cli, '{ // comment\n}');
  assert.throws(() => uninstall(plan.prefix, { run: () => {} }), /not readable/);
  assert.equal(fs.readFileSync(cli, 'utf8'), '{ // comment\n}');
  assert.ok(fs.existsSync(plan.prefix));
});

test('the installer does not save the Claude account of the shell that runs it', t => {
  const directory = home(t);
  const plan = planInstall({ home: directory, configHome: path.join(directory, 'config'),
    stateHome: path.join(directory, 'state'), dataHome: path.join(directory, 'data'), shell: ['/bin/sh'],
    env: { ...process.env, CLAUDE_CONFIG_DIR: '/swap/account-1' } });
  assert.ok(!JSON.stringify([plan.files, plan.options]).includes('/swap/account-1'));
});

// What 0.4.2 and older left on disk: claudeConfigDir in the configuration,
// and a manifest that records that content.
function olderInstallation(t) {
  const installed = installedHome(t);
  const { plan } = installed;
  const config = JSON.parse(fs.readFileSync(plan.configFile, 'utf8'));
  const write = changes => {
    const content = JSON.stringify({ ...config, ...changes }, null, 2) + '\n';
    fs.writeFileSync(plan.configFile, content);
    return content;
  };
  const content = write({ claudeConfigDir: '/swap/account-1' });
  const file = path.join(plan.prefix, '.installation/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.files.find(item => item.path === plan.configFile).installed =
    require('node:crypto').createHash('sha256').update(content).digest('hex');
  fs.writeFileSync(file, JSON.stringify(manifest));
  fs.appendFileSync(path.join(plan.prefix, 'package.json'), '\n');
  return { ...installed, write };
}

test('an upgrade accepts an edited claudeConfigDir and retires the field', t => {
  const { plan, write } = olderInstallation(t);
  assert.equal(readConfig(plan.configFile).claudeConfigDir, '/swap/account-1', 'the older format stays readable');
  write({ claudeConfigDir: '/home/u/.claude' });
  assert.equal(install({ ...plan.options, run: () => {} }).changed, true);
  assert.ok(!Object.hasOwn(readConfig(plan.configFile), 'claudeConfigDir'));
  assert.deepEqual(readConfig(plan.configFile).shell, ['fish']);
});

test('an upgrade still refuses any other edit of the recorder configuration', t => {
  const { plan, write } = olderInstallation(t);
  const edited = write({ claudeConfigDir: '/home/u/.claude', intervalMs: 5000 });
  assert.throws(() => install({ ...plan.options, run: () => {} }), /changed after installation/);
  assert.equal(fs.readFileSync(plan.configFile, 'utf8'), edited);
  assert.ok(fs.existsSync(plan.prefix));
});
