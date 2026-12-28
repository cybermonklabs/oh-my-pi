# RPC idle compaction: parked design (INFRA-9191)

Status, 2026-12-28: parked. This branch keeps the work; nothing on it ships.

## Do not ship the commit below this note

`ee5cdc47` ("fix(coding-agent): run idle compaction in RPC mode") put a revocable lease on every idle
compaction pass and revoked it at every foreground entry point. It is not on the release line, and it has
no pull request. It must not ship as is:

- The wait for the session transition that it added to `#dispatchCustomMessage` hangs `/new`, `/clear`
  and session switches whose hooks send a `triggerTurn` or aside message: the hook waits on the
  transition that waits on the hook.
- Its disposed-session `return false` breaks the promise that a message admitted before disposal gets
  its turn.
- 14 session tests fail on it in sami-checks run 52309778046; 12 of them hang.
- Its round-6 review asked for changes with eight blockers. Four repeat earlier kinds on new paths
  (extension hooks after the aborted end, shake's save-fallback artifact, image-description spend after
  revoke, and the deadlock above). Four are new: a partially loaded session cannot start the pass, an
  aborted handoff publishes its file, a slow local command or a vetoed `new_session` leaves idle work
  unarmed, and idle shutdown still admits serial frames.

Six review rounds each found new races, because every await point in compaction, hooks, handoff and
image handling became a revocation point.

## When to build it

Only when a config that RPC sessions read turns `compaction.idleEnabled` on. omp's default is off
(`packages/coding-agent/src/session/context-settings.ts`, `compaction.idleEnabled`, `default: false`).
On 2026-12-28 the configs that had turned it on were rolled back, so no RPC session asks for idle
compaction now. If the Claude Code and Codex settings come back with idle compaction on, build the
design below.

## Design

Start from the release line, not from `ee5cdc47`. Change `packages/coding-agent/src/modes/rpc/rpc-mode.ts`
only, plus tests and `docs/rpc.md`. Copy interactive mode instead of adding new session machinery:

1. When startup has finished, call `session.enableIdleMaintenance({ isBlocked })`, as
   `interactive-mode.ts` does. `isBlocked` is true while startup is unfinished, a serial command is
   running or queued, or a shutdown was requested. Pass no `onRecap`: RPC mode shows no recap.
2. In the input dispatcher, before a frame runs that starts a turn, changes the session or rewrites
   history (the serial commands `docs/rpc.md` lists), stop a background idle pass if one runs:
   `session.abortCompaction()`, then wait until `session.isCompacting` is false. These are the steps
   `clear_context` already takes in `rpc-mode.ts`. This is the only place RPC mode stops idle work.
3. After every serial command ends (answered, failed or vetoed), call `session.refreshIdleMaintenance()`,
   so a command that started no turn, or a vetoed `new_session`, re-arms the quiet stretch.
4. On stdin EOF, keep the existing teardown, which already calls `abortCompaction` for a background
   compaction.

Leave `agent-session.ts`, `session-maintenance.ts` and `idle-maintenance.ts` unchanged: no lease, no
generation checks, and no wait in `#dispatchCustomMessage`.

What RPC mode then shares with interactive mode, unchanged: an aborted idle pass behaves as an aborted
interactive idle pass does today. The late writes the round-6 review found on abort (a handoff file, a
shake fallback artifact, image-description spend) are behaviours of `abortCompaction` itself. Fix them
there, each in its own change with its own test, if they matter; they are not part of this design.

## Acceptance

New RPC tests:

- With idle compaction on, a pass starts after the quiet stretch and commits.
- A `prompt` during the pass stops it (`auto_compaction_end` with `aborted: true`), then runs; the
  transcript holds no summary from the stopped pass.
- `new_session`, `switch_session` and `compact` during the pass each stop it first.
- A command that starts no turn, and a vetoed `new_session`, each re-arm the stretch: a second pass
  starts.
- stdin EOF during the pass ends it and exits 0.
- No recap frame is ever sent.
- With `compaction.idleEnabled` off (the default), no pass starts.

Existing tests that must still pass unchanged: the describe blocks "triggerTurn aside", "run starts
inside a session reset", and "prompt and triggered custom message run admission", and every RPC startup
and shutdown test.
