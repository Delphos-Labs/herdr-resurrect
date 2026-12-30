# Native Herdr port

This is the native port. It is installed on WSL and the Coder host through the dotfiles mise pin.
The live recorder and identity adapter currently support Linux, including
Debian under Windows Subsystem for Linux and the Coder host.

## Implemented

- A client for the installed core's line-based `hc connect` protocol.
- Validation and terminal remapping for saved, weighted terminal-only layouts.
- Per-process Claude, OpenCode and Antigravity CLI (`agy`) identity validation.
- An OpenCode terminal plugin that tracks root conversations without tmux.
- Atomic, private snapshots with bounded retention and recoverable writer locks.
- A recorder that runs independently of its launching client.
- Guards against empty post-restart captures and partial agent loss.
- A guarded restore executor with canonical commands and duplicate prevention.
- Capture and restore adapters for full-file tuicr reviews, `btop` and dashboards.

A recovered Claude keeps its `--settings` value, JSON or file path, so hooks and
other settings passed at start still apply. A relative path is saved as an
absolute one, from the process's directory at capture, so it can be wrong for a
process that changed directory after it started. The saved copy is in the
owner-only state directory, and the restore preview and launch errors omit it.
The value is also on the recovered program's command line, as it was on the
original one, and Herdr Core receives that command. If a settings file is gone
at restore time, recovery does not remove the option. Other start options, such
as `--model`, permission flags, `--mcp-config` and system prompts, are not
repeated: some can undo a later choice in the conversation, widen access, or
hold more secrets.

Lost programs restart by themselves. Herdr Core reruns the shell hook for a kept
terminal that lost its program, and the hook starts the saved program there.
No preview, approval or panel is needed. See
[the design record](../plan/auto-recovery.md). The recorder starts programs in one case only: Herdr Core lost its own state, and
the recorder then restores the saved layout by itself. The restore command stays for an older snapshot. Real Linux core-loss tests passed for Claude, OpenCode,
tuicr, btop and gh-dash; see [the results](../plan/checkpoint_2_results.md).
The service installer and a status panel exist. Never test recovery by
stopping the live core or its agents.

The new OpenCode tracker records process-start evidence. Old tracker files
without this evidence are refused, rather than trusted after process-ID reuse.
The recorder reads Claude's native per-process session records.
It looks in the `CLAUDE_CONFIG_DIR` of the Claude process, or in `~/.claude` when
that variable is unset. The `claudeConfigDir` field that older versions saved is
ignored, and an upgrade removes it, even after a manual edit of that field.

You can edit Herdr Core's `config.toml` after installation, for example to add
`draft_wait`. An upgrade and a removal keep your lines. They stop, and change
nothing, if the installed `shell` line changed.

`health.json` and the panel list each live pane whose program was not identified,
with the reason. That program would not come back after a restart.

Antigravity CLI 1.5.20 is supported on Linux with its default
`~/.gemini/antigravity-cli` storage. Capture reads the conversation presence lock
held by the live `agy` process, checking its process start time and lock inode.
It does not use the latest conversation in a workspace or a stale launch argument.
Restore checks the saved SQLite conversation identity and runs
`agy --conversation <id>`. Missing, ambiguous or invalid identities stay unresolved.
An older unsupported snapshot cannot recover an Antigravity identity it never saved.

## Verification

Use Node 22.15 or newer and the project's installed dependencies:

```sh
npm ci
npm test
npm run test:integration
```

Integration tests need Linux, `ps` and `hc 0.1.21`. Set `HERDR_TEST_HC` to an
explicit core binary if needed. The tests create their own core session,
runtime directory, configuration and state. They never stop the live core.

Fixtures imitate agent session records and exercise the actual OpenCode
tracker against a controlled UI context. They do not launch paid agent sessions
or prove actual OpenCode plugin loading inside its terminal interface.

## Real acceptance tests

`npm run test:real` is separate from the default tests. It launches real signed-in
Claude and OpenCode terminals and makes short model requests. It uses real
tuicr, `btop` and the installed `gh dash` extension too.

It stops only its isolated cores and test programs. It does not stop the live
core, reboot the machine or install services. Test transcripts and receipts
remain under `.local/acceptance/`.

Set `HERDR_TEST_BTOP` to an existing `btop` binary. The fallback path is the
worktree-local package extracted under `.local/acceptance-tools/btop/`.
This is not a system-wide installation.

The agent test creates a private Claude profile. Explicitly authorize that
profile to trust only its generated test folder:

```sh
HERDR_ACCEPT_WORKSPACE_TRUST=1 npm run test:real
```

The profile records approval only for its generated `.local/acceptance/` path.
It does not change the real user profile or disable tool permission checks.
The test is a failure until actual post-restore histories and tool views pass.

Sign in with `CLAUDE_CONFIG_DIR` pointing at `.local/claude-auth` before the
agent test. That private profile is outside the receipts directory. The test
does not copy credentials and removes the rejected environment API key from
Claude's launch environment. Authentication is checked before model requests.
`HERDR_TEST_CLAUDE_CONFIG_DIR` may select another private profile under `.local/`.

## Manual capture

This command reads the selected core and writes only the specified state
directory. It does not install a service or change the core layout.

```sh
node bin/native-recorder.js --once \
  --state-dir /absolute/persistent/state \
  --opencode-state-dir /absolute/process-tracker/records
```

Without `--once`, the recorder captures once per minute. A terminal-launched
recorder is not a substitute for the host-service installer planned next.
The caller must choose the correct core environment. No command here restores
programs or edits Herdr's installed settings.

Native Windows process capture, service installation, desktop visual acceptance
and the native mod UI remain in later checkpoints. Full-file tuicr recovery is
implemented for testing; other review modes remain unsupported.
