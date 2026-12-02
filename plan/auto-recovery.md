# Design record: unattended recovery

Date: 2 December 2026. Branch: `feat/auto-recovery`, from `origin/main` at `bba6880`.
Status: implemented and tested against isolated cores. Not installed. Not proved
by a real machine restart or a real signed-in agent.

This record replaces the approval policy in [plan.md](plan.md). The line "No
automatic restore initially" there no longer applies.

## Where things are

| Thing | Location |
|---|---|
| Repository | https://github.com/Delphos-Labs/herdr-resurrect |
| Local checkout | `~/delphos_labs/herdr-resurrect` |
| Worktrees | `~/delphos_labs/worktrees-herdr-resurrect/<branch>` |
| This work | `~/delphos_labs/worktrees-herdr-resurrect/auto-recovery` |
| Installed copy | `~/.local/share/herdr-resurrect/current` (installed by the dotfiles mise pin) |
| Configuration | `~/.config/herdr-resurrect/config.json` |
| Saved state | `~/.local/state/herdr-resurrect/snapshots` |
| Recorder service | `systemctl --user status herdr-resurrect.service` |
| Status command | `herdr-resurrect status` |

## Requirement

Michael, 2 December 2026:

> I don't ever want to manually approve this stuff. It should just restart herdr
> the way I left it if it dies.

Recovery must need no checkbox, command or panel. Agent sign-in and tool
permission checks stay in force. Recovery reopens a conversation. It does not
replay prompts, shell history or an interrupted tool operation.

## Verdict on the proposed direction

The proposal was right about the gates and wrong about the owner.

It was right that removing the prompt is not enough. Four gates blocked
unattended recovery on `origin/main`:

| Gate | Where (`origin/main`) | Effect |
|---|---|---|
| The hook waits for an approval file | `bin/native-shell.js:51-108` | Every lost program stops at "Recovery is waiting" |
| No save after a restart | `native/store.js:169-171` | `recovery-pending` blocks all saving until a manual `reconcile` |
| Whole-snapshot verification | `native/store.js:85-122` | One unsupported pane that became a shell fails `reconcile` for all panes |
| One bad pane stops the plan | `native/restore.js:87,117` | A missing conversation throws, and no pane is restored |

It was wrong to add a host recovery loop that compares saved targets with live
terminals. That loop is the dangerous part, not the safe part. It must decide
which missing terminals were lost and which the user closed. It has only a
snapshot that can be 60 seconds old. A tab closed after the last capture looks
the same as a lost tab. `planRestore` on `origin/main` has this defect: it
launches every saved pane that has no live terminal (`native/restore.js:102-130`).
That is acceptable behind a manual preview. It is not acceptable unattended.

Herdr Core already makes that decision, and it makes it from its own durable
terminal table, not from our snapshot. So the smallest design gives Herdr Core
the decision and gives the hook the launch.

## Herdr Core behaviour this design depends on

Documented in `hc --help` and `hc schema` (hc 0.1.21), and confirmed on an
isolated core on 2 December 2026:

| Event | Observed result |
|---|---|
| Program exits with a code, zero or not | Terminal is `finished`, reason `exited`. The hook does not run |
| `hc kill` or the app closes the tab | Terminal is `finished`, reason `killed`. The hook does not run |
| Program dies by signal | Same terminal address, new process. The hook runs |
| `hc server restart` (planned, for example an update) | Same processes. The hook does not run |
| `hc server stop` then `start` (programs lost) | Each live kept terminal gets the hook, with the same address. Finished terminals stay finished |
| Core identity across stop and start | Unchanged |

All 15 live terminals on the WSL core had `keep = true` on that date.
The 28 November restart on WSL showed the same path: the hooks ran and reached
the old approval prompt.

## Ownership model

| Owner | Decides or does |
|---|---|
| Herdr Core | Which terminals exist, which were lost and which ended. It reruns the hook only for a lost kept terminal |
| Shell hook (`bin/native-shell.js`) | Runs inside the lost terminal. Reads the saved program for its own address. Checks host and core identity. Verifies the conversation. Starts it once |
| Resume script (`bin/native-resume.sh`) | Runs the program. When the program ends, records the exit code and leaves the shell in the tab |
| Recorder (`bin/native-recorder.js`) | Observes and saves. It starts programs in one case only: Herdr Core lost its own state |
| Panel and `herdr-resurrect status` | Show state. Not needed for recovery |

One terminal holds one hook process, so one terminal cannot start two programs.
No lock, ticket or launch ledger is needed for that. Two panes could still name
the same conversation; the store drops the stale one (see the lifecycle). Desktop clients do not take
part, so two clients that connect together change nothing.

The hook does not start the agent as the terminal's own program. Herdr Core
closes a terminal whose program exits with a code. A resumed agent that failed
at once would close its tab and hide the failure. The resume script keeps the
tab, prints the exit code and never runs the program a second time.

## Saved state and per-pane lifecycle

A saved program record with state `exact` or `tool` is a recovery target. A
later capture is an observation. `SnapshotStore.save` (`native/store.js`) applies
these rules for each pane. Panes are matched by layout identity, not terminal
address, so a target survives a terminal remap.

| Observation of a pane that has a target | Meaning | Result |
|---|---|---|
| A supported program with an exact identity | Running, or the user started other work | The new record replaces the target |
| Shell or unsupported program, same terminal process as when the target was verified | The program ended and its terminal survived | Target dropped. It stays closed |
| Shell, and the resume script recorded a nonzero exit code after the target was last verified | The recovered program died, for example by an out-of-memory kill | Target kept |
| The same conversation is exact in another pane | The user reopened it elsewhere | Target dropped, so it cannot start twice |
| Terminal `finished` with `killed`, or `exited` with code 0 | The user closed it | Target dropped |
| Pane absent from the layout | The user closed the tab | Target dropped |
| Shell, new terminal process, recovery exit code 0 | The resumed program ran and ended normally | Target dropped |
| Shell or unresolved, new terminal process, anything else | The program was lost and is not back | Target kept. `observed` records what the pane shows and why |

The "terminal process" is the terminal's root process ID and start time
(`root` in each record). It changes only when Herdr Core replaces a lost
program, so it separates "ended in place" from "lost".

Each automatic launch writes `recovery/<terminal>.json` in the state directory:
the hook's process identity, the time, the target and any error. The resume
script writes `recovery/<terminal>.exit`. Capture attaches these to the pane
only when they belong to the terminal's current process.

Removed: `recovery-pending`, `empty-state-needs-confirmation`, `reconcile`,
`assertRecovered`, the `pending/` and `requests/` approval files.

One whole-snapshot hold remains, `layout-lost`. It applies when the boot or core
identity changed and the core shows none of the saved panes, and those terminals
are not recorded as closed. That means Herdr Core lost its own state. The
save is refused so the empty core cannot erase the saved work. In the same
cycle the recorder restores the saved layout and starts each saved program in a
new terminal, then captures and saves again. No approval is needed. A restore
that fails is tried again on the next cycles, three times at most. Michael
accepted the cost on 2026-12-02: a tab closed after the last capture can reopen.

`SnapshotStore.load` now falls back to the newest valid retained snapshot when
`last.json` is damaged. Before, a damaged `last.json` stopped every later save.

## Failure cases, ordered by impact

1. **A coordinator would reopen tabs closed after the last capture.** Evidence:
   `planRestore` launches each saved pane with no live terminal. Avoided by not
   building it. Test: "closed tabs and ended programs stay closed".
2. **A failed resume closes its tab without a trace.** Evidence: exit with a code
   is final in Herdr Core. Handled by the resume script.
3. **A program the user ended comes back after the next restart.** On
   `origin/main` the store kept a target whenever a pane showed a shell.
   Handled by the terminal-process rule.
4. **One unsupported pane blocks all saving.** This is the 28 November state on
   WSL. Handled by per-pane rules. On upgrade the stuck snapshot needs no edit:
   its eleven Claude panes are observed again as exact, and the old unsupported
   record is replaced by what the pane runs now.
5. **A program that keeps taking its terminal down restarts for ever.** Handled:
   three unverified restarts of one terminal in ten minutes, then a shell with
   the reason. A restart that a capture saw running does not count, so repeated
   machine restarts do not disable healthy panes.
6. **Wrong conversation in a pane.** The hook refuses when the core identity or
   host identity differs from the saved one, and it verifies that the saved
   conversation exists before launch. These checks existed and stay.
7. **A damaged `last.json` stops recovery and saving.** Handled by the fallback.

## Answers to the review questions

1. **Loss or normal exit?** Herdr Core decides. The hook runs only after loss.
   See the behaviour table.
2. **Core update with surviving holders?** Nothing runs. Tested with
   `hc server restart`: same process IDs, zero launches.
3. **Can an old checkpoint reopen a closed tab?** No. A closed terminal is
   `finished` in Herdr Core's table, so the hook never runs for it.
4. **Which identities are durable?** The host identity file
   (`<state>/host-id`) and the core identity are durable and are checked. The boot
   identity changes on every restart and no longer gates anything by itself.
5. **Who owns each launch?** The hook in that terminal. Nothing else launches.
6. **Crash after launch, before success is recorded?** No ledger exists to
   corrupt. The attempt is recorded before launch. A second loss makes Herdr Core
   run a new hook in the same terminal. Tested with two core stops in a row.
7. **Failed panes keep targets while other work saves?** Yes. See the lifecycle.
8. **What supersedes an unresolved target?** A new exact program in that pane, a
   closed tab, or a clean exit of the resumed program. An unsupported program
   started in the fallback shell does not supersede it; the target is tried
   again at the next loss of that terminal.
9. **Bounded retries, visible failure?** Three per terminal per ten minutes. The
   reason prints in the terminal and appears in `herdr-resurrect status` under
   `snapshot.waiting`.
10. **Windows desktop window restart?** Not investigated and not in this
    repository. Programs live in the WSL or VM core and do not need the window.
    See open decision 3.
11. **Prompt capture?** Not built. Herdr Core offers `events.subscribe`. See open
    decision 2.
12. **Honest loss window.** Closed tabs and programs that were the terminal's
    own program: none, because Herdr Core records them at once. Everything the
    recorder must see has a window of one capture interval, 60 seconds: a
    conversation switch, and the end of a program typed into a pane's shell. If
    the core stops inside that window, the pane resumes what it ran at the last
    capture. So a program ended in the last minute can come back once. Measured
    on an isolated core. Capture on events would close this window; see open
    decision 2. Unsent input, process memory and an interrupted tool call are
    never saved.

## Evidence

Commands: `npm test` (99 pass) and `npm run test:integration` (10 pass), both on
WSL with hc 0.1.21 and Node 24.

`test/integration/auto.test.js` uses a real isolated core and the real hook.
The agents are stand-ins that write the same identity records as the real
tools. "Core stop" is a real `hc server stop` and `start`.

| Required evidence | Test | Kind |
|---|---|---|
| Two conversations in one folder do not mix | `a core stop restores every supported program...` | Actual core loss, stand-in agents |
| Claude, OpenCode and `agy` beside an unsupported program | same | same |
| No panel, no input | same: only recorder cycles run | same |
| One missing conversation does not stop the others | same | same |
| Snapshots continue after partial recovery | same | same |
| A failed pane keeps its identity | same | same |
| Repeated cycles and clients start nothing | same | same |
| Interrupted recovery starts no duplicate | `repeated failed restarts stop...` | Two core stops in a row |
| Closed tabs stay closed | `closed tabs and ended programs stay closed...` | Actual core loss |
| Surviving-holder core restart | same | Actual `hc server restart` |
| Damaged write recovers from a valid checkpoint | `test/native/store.test.js` | Unit |
| Herdr Core lost its own state | `a core that lost its own state gets the saved layout...` | Actual core state deletion, stand-in agents |
| Bounded retries, failure shown in the tab | `repeated failed restarts stop...` | Actual core loss |

Not proved:

- A real machine restart with this version.
- Real signed-in Claude, OpenCode or `agy` through the new hook. `test/inplace`
  and `test/acceptance` were not run. `test/inplace/opencode.test.js` was edited
  for the new flow and is untested.
- The panel under `herdr-app check`.
- An abrupt power loss.

## Independent review

A separate reviewer read the diff and ran probes on isolated cores. It found
five defects. Four are fixed: a duplicate start when a failed pane's conversation
was reopened in another pane; a recovered program killed by a signal lost its
target; the fallback shell inherited the recovered program's Claude profile
variable; and the duplicate test counted the wrong process. The fifth is the
60-second window in answer 12, which is now stated and not fixed.

Known limits, not fixed: a program that suspends itself under the resume script
has no job control, as before; process identity is compared without the boot
identity, so a process ID and start-time collision across boots could drop one
target.

## Open decisions for Michael

1. **Automatic restore when Herdr Core loses its own state.** Decided on
   2026-12-02: automatic. The recorder restores the saved layout by itself.
   A tab closed in the last minute before the loss can reopen; Michael accepted
   that.
2. **Capture on events.** Subscribing to Herdr Core events would cut the 60-second
   identity window to a few seconds. Recommendation: do it only if a wrong
   conversation is ever resumed in practice.
3. **Desktop window restart on Windows.** A separate mechanism on the Windows
   side. Recommendation: decide after this version runs for a week; the window is
   a view and its loss costs no work.
4. **Install.** The change is uncommitted. Installing replaces the hook for new
   and recovered terminals only. It does not restart the core or any agent.

## Implementation sequence used

1. Hook launches without approval; resume script keeps the tab. Proof:
   integration test 1.
2. Store rules per pane; gates removed. Proof: `store.test.js`, integration tests
   1 and 2.
3. Retry limit and recovery records. Proof: `recovery.test.js`, integration test 3.
4. `planRestore` tolerates a pane that cannot be restored; approval exchange
   removed. Proof: `restore.test.js`.
5. Status and panel show waiting panes. Proof: integration test 1, `mod.test.js`.
