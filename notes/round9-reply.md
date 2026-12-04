Round 9 of the Oh My Pi member: the 4 blocking findings of the reads of `53d7e365` by GPT-6.1 Sol (dispatch://LINUX-2309/comment/dcb78ee4-8ccd-4e43-a087-60e3dfa61fad, finding 1) and Kimi K3.1 Pro (dispatch://LINUX-2309/comment/44983280-7807-46ca-83ba-9699a3c21782, findings 1 to 3), as dispatch://LINUX-2309/comment/ac7d6096-a81a-4c65-a6a4-a1b4455d8241 asks. Each has rows that fail at `53d7e365`, each is classed by its rows at `53d7e365` and at `ba438879`, and each is fixed. Kimi 1 is fixed as spec v15 (dispatch://LINUX-2309/spec, approved in dispatch://LINUX-2309/comment/05c03262-354c-4a9d-ac90-ba317015c860) states it: the Design's paragraph "A usage limit on a model with no other candidate", and the one exception that R3's call-guard sentence names. No finding is a note, and none failed to reproduce.

### Head
- `legion/LINUX-2309-v6` = `d1e04905bd0112180c1fa4ea4dd9a612b49a8882`: 12 commits on `ba438879` (the spike `1c5d4f73aa` and 11 part commits, by `jobrunner/squash.sh`), pushed with lease over `53d7e365`. Its tree `dab186352f` is the tree of the integration commit `b35a0ff562` on `legion/LINUX-2309-v9-int`.
- The diff since `53d7e365` is 19 files, 707 lines added and 127 removed, for the next reads.
- Each slice is kept as `legion/LINUX-2309-v9-<slice>` (cooldowns, recovery, advisor, stops), with its controls `legion/LINUX-2309-v9-ctl-<base>-<slice>` (`ctl2` for recovery's final rows).

### Models that wrote this round
- The slices cooldowns (Sol 1), advisor (Kimi 2) and stops (Kimi 3) were written by the same Claude Opus 5.5 subagents as in round 8, which report that they ran as Claude Opus 5.5.
- Kimi 1: a Claude Opus 5.5 subagent wrote the rows and read the tip; a second subagent, asked on Claude Opus 5.5, wrote the walk-only fix. The harness's record of that second subagent says the gateway served it on its fallback `model-gateway/gemini-4-neon:high`, so that fix is gemini-4-neon's work.
- Integration (the merges, the merged `suppressSelector` of Sol 1 and Kimi 1 in `model-registry.ts`, a merged doc passage, the CHANGELOG, the squash, the runs and this reply): Claude Opus 5.5.
- No OpenAI or Kimi model wrote any part.

### Each finding: its rows, its results, its fix
Rows are in `packages/coding-agent/test/`; `R9-x` is `model-route-rows-round9-x.test.ts`, with the line at the head. Each row ran on the head's tree and on controls, each a base's tree plus the head's 29 row files (`make-ctl.sh`): `53d7e365` is `legion/LINUX-2309-v9-ctl3-53d7e365` `55c2fca4b5` (Job `linux-2309-omp-test-dh5nc`), and `ba438879` is `legion/LINUX-2309-v9-ctl3-ba438879` `632f461fc2` (Job `7znrv`). At the head every row passes (Job `r13sq-rows`, `linux-2309-omp-test-9vzsf`). The classes are R5's, as in round 8. `AS` is `packages/coding-agent/src/session/agent-session.ts`, `TR` is `src/session/turn-recovery.ts`, and `src/` paths are under `packages/coding-agent/`.

| Finding | Rows at the head | At `53d7e365` | At `ba438879` | Class | Fix at the head |
|---|---|---|---|---|---|
| Sol 1: a worker's own live cooldown wins before the owner sync | R9-cooldowns:53 (the worker holds T+10 min, the owner T+60 min with its broadcast undelivered, the worker records T+5 min); outcome :67 (a worker session on [Sol, Opus] at T+11 min); :79 (the worker session's transcript, reopened alone at T+11 min) | fail ×3: the returned cooldown and the worker's deadline are T+10 min; both sessions send to Sol | fail ×3: the base returns no cooldown and shares none between threads | in the member's new API (the worker's synchronous owner write); also on a path inside the one rule (task subagents) | `ModelRegistry.suppressSelector` asks the owner first, whatever the worker's own record holds, and keeps the cooldown that stands (`src/config/model-registry.ts:4817-4829`); a closed or timed-out link keeps the one that stands of the worker's record and the write. `ModelRouter.recordFailure` reports and writes to the transcript what it returns. |
| Kimi 1: no cooldown for a usage limit when no other candidate exists | R9-recovery:58 (the record lasts at least 5 minutes, and the next prompt inside it still goes to Sol); :71 (no walk, no `retry_fallback_applied`); :78 (the registry records Sol's cooldown); :84 (the next prompt goes to Sol at once); :94 (a second session whose chain lists Sol after its failing model skips Sol during the 5 minutes); :110 (a session serving a fallback of Sol does not return to it during them) | :58, :78, :94, :110 fail: Sol is not cooling, the second session walks to Sol, the fallback session returns early; :71, :84 pass | all 6 pass | REGRESSION | A usage limit of a model with no other candidate records a walk-only cooldown (`TR:3357`). Walks and returns of other sessions pass the model over until it ends; neither the router nor the call guard refuses it for the session's own requested model while that session serves no fallback, so its next prompt and its recovery by a reset or a top-up reach the model; a session of another chain that requests the model itself, with no walk, is not refused either, as at the tip, where only walks read the record (`src/session/model-cooldown-guard.ts:47`, `src/session/model-router.ts:84`, `:145`, the `returning` mark `TR:2614-2626`, `:2874`; the advisor's walks too, `session-advisors.ts`). The record's kind goes through the registry's merge rules (a cooldown that holds every request stands over a walk-only one), the worker mirror's protocol and the transcript entry (`AS` `#recordCooldownEntry`). Kimi's row asked the next prompt not to go to Sol; spec v15 settles that the tip's rule holds, so :58 checks what the tip does. The 13 saved-reset tests pass unchanged. |
| Kimi 2: with automatic compaction off, the advisor's fit is skipped when the next batch stays on the route the history grew on | R9-advisor:66 (two turns of about 4,000 tokens each on an 8,000-token Sonnet); :84 (Kimi's case: GPT-4o mini refuses with `cyber_policy`, the batch goes to Sonnet, the next batch stays on Sonnet) | fail, fail: the second batch goes to Sonnet larger than its window | fail, fail: the same | PRE-EXISTING, on a path inside the one rule (advisors) | The `else if (!newRoute) return false` return is gone: the history is fitted to the route the batch takes with automatic compaction on or off, new route or the same; with no compaction method configured, a history that does not fit goes on a fresh context; promotion still needs automatic compaction (`src/session/session-advisors.ts:2639-2666`). |
| Kimi 3: a fail-closed preflight refusal becomes `return false`, so `triggerTurn` does not reject with `no_route` | R9-stops:39 (`sendCustomMessage` with `triggerTurn`, usage depleted under `fail-closed`); outcome :71 (an extension's `pi.sendMessage`: nothing is sent and the host reports the failed send) | fail, fail: the call resolves `false` with no stop; the host reports nothing | :39 fail (a plain `Error`, no `no_route`, the message lost); :71 pass | REGRESSION | One builder of the stop, `noRouteStop` (`src/session/model-router.ts:176`), used by the run's route hook (`AS:5187`); the `fail-closed` refusal before a turn throws `ModelCooldownError` with that stop and the same text (`TR:3095`); the extension's turn keeps the message and hands the stop to the sender (`AS:13685`), so `sendCustomMessage` rejects with it (`AS:13908`), and `prompt()` rejects with it too. |

**Counts of the 13 round-9 rows.** At `53d7e365`: 11 fail and 2 pass (Kimi 1's :71 and :84, which check that no walk starts and that the next prompt reaches Sol, as at the tip). At `ba438879`: 6 fail and 7 pass (the 6 rows of Kimi 1 and Kimi 3's outcome row). At the head: 15 pass. By finding: 2 regressions (Kimi 1, Kimi 3), 1 in the member's new API (Sol 1), 1 pre-existing inside the one rule (Kimi 2), all 4 fixed.

**Existing tests changed:** none. One behaviour beside the findings: an RPC slash command whose extension send meets the `fail-closed` refusal now reports `prompt_result` `aborted` instead of `completed` (read from the code, not run); the host's `extension_send` report carries the stop.

### Writers of the requested model and of the serving route at the head
No writer was added, changed or removed this round (`jobrunner/writers.sh` at `d1e04905`); the lines moved:
- **Requested model:** construction `AS:3228`; the one setter `AS:5297`; a reload of the same transcript `:17755`; a rolled-back switch `:17937`; refits of its own row `:9567`, `:16540`, `:16548`, `:19856`; the advisor's requested model at promotion `session-advisors.ts:2606`.
- **Serving route:** the run's route hook `packages/agent/src/agent.ts:1662`; between runs `AS:5330`; a rolled-back switch `AS:17942`; same-route refits `AS:9578`, `:16538`, `:16560`, `:19864` and `agent.ts:1825`; `agent.ts:1780` and `:1795` are the bodies of `setModel` and `refitModel`; `src/collab/guest.ts:862` is a collab guest's replica.
- **Provider requests:** the call guard is installed for the session tree as in round 8; it refuses every cooling route except a walk-only record (Kimi 1).

### Full run at the head (`c-member-tests`)
The list is `make-list.sh` at the head: 271 test files, every test file of `packages/coding-agent` and `packages/agent` that the member adds or changes against `ba438879` (the 29 row files among them), and the existing test files of the walk, retry, fallback, compaction, advisor, startup and `cyber_policy` areas. All ran at `d1e04905`:

| Job | Files | Pass | Fail | Skip | check:types |
|---|---|---|---|---|---|
| `r13sq-rows` (`linux-2309-omp-test-9vzsf`) | the 29 row files | 190 | 0 | 0 | not run |
| `r13sq-list-00` (`g7rdf`) | 80 | 1,077 | 0 | 6 | not run |
| `r13sq-list-01` (`b5wft`) | 61 | 1,061 | 0 | 0 | not run |
| `r13sq-list-02` (`fgsrp`) | 64 | 588 | 0 | 7 | not run |
| `r13sq-list-03` (`t7qp2`) | 66 | 1,039 | 0 | 83 | no errors in 5,599 files |

All 271 files: 3,765 pass, 0 fail, 96 skip. The snapcompact test that timed out in round 8 passed in this run.

### Controls (Verification v15, eight bases)
Each control is its base's tree plus the head's 29 row files and their helpers (`make-ctl.sh`, branches `legion/LINUX-2309-v9-ctl3-<base>`), run on those 29 files (190 rows). The 177 rows of earlier rounds give the results of round 8 at each base, except one, below.

| Base | Control commit | Job | Pass / fail | Rows of earlier rounds | Round-9 rows | Row (i) |
|---|---|---|---|---|---|---|
| `ba438879` (sami base) | `632f461fc2` | `linux-2309-omp-test-7znrv` | 50 / 140 | 43 / 134 | 7 / 6 | passes |
| `7f9a840a` (round 3, old natives) | `2ad1903ae1` | `6b87l` | 59 / 131 | 53 / 124 | 6 / 7 | passes |
| `d7d62f1e` (round 4, old natives) | `09203ab693` | `l5p8z` | 58 / 132 | 53 / 124 | 5 / 8 | passes |
| `756d44ac` (round 5) | `66554bc9da` | `dgdd2` | 71 / 119 | 65 / 112 | 6 / 7 | passes |
| `9aa51ddd` (round 6) | `61acbf43e3` | `jdpk4` | 97 / 93 | 95 / 82 | 2 / 11 | passes |
| `e23d9142` (round 7) | `ab65b31050` | `vqsdx` | 115 / 75 | 113 / 64 | 2 / 11 | passes |
| `87d725fd` (round 8) | `43ec3d79e0` | `58r48` | 155 / 35 | 153 / 24 | 2 / 11 | passes |
| `53d7e365` (round 9) | `55c2fca4b5` | `dh5nc` | 179 / 11 | 177 / 0 | 2 / 11 | passes |

The exception: round 8's advisor gap B row (`model-route-rows-round8-advisor-routes.test.ts:67`) failed at `ba438879` here, where it passed in round 8. Run alone three more times on the same control it failed twice and passed once (`q6vxf`, `9c525` fail at about 2.2 s; `sfqsj` passes at 1.2 s): at the base its result depends on timing. So gap B is a regression or a case that fails at the base too, on the advisor's path, inside the one rule; it blocks either way, and it is fixed. At the head it passed in every run: the 29-file Job and three runs of its own file (`trblj`, `v68vx`, `pkd8q`, 186 to 284 ms).

### Every other test file
The other 2,306 test files of `packages/coding-agent` and `packages/agent` ran at `d1e04905` in 14 Jobs, `r13rest-00` to `r13rest-13` (`linux-2309-omp-test-89j8v`, `hdwx9`, `p7jct`, `8hkmm`, `2srq4`, `jrqlg`, `m9xgx`, `h5ppz`, `42mhc`, `nsqw9`, `p89fb`, `tjjmz`, `dg524`, `t5zr5`): 30,792 pass, 12 fail, 1,964 skip. No failure is one that `53d7e365` lacks:

- Nine are the tests that fail at `ba438879` and at the tree of `87d725fd` (rounds 6 to 8): `cli/worktree-add-interrupt` (1), `launch/broker-persist-backoff` (4, 30 s timeouts), `model-registry-refresh-slices` (1, a 5 s timeout), `tools/chromium-probe` (1), `tools/sqlite` (1) and `write-read-projection` (1).
- Three are timeouts of tests that no round-9 file touches. Each ran alone four times at the head and four times at `53d7e365`, at the same time, in one Job per run with the three files (head: `dhpst`, `bfjs8`, `st2ct`, `m6l9t`; `53d7e365`: `6xf6k`, `vgwgf`, `tvp8z`, `cj5nh`):

| Test | In the rest Job | Alone at the head (runs 1-4) | Alone at `53d7e365` (runs 1-4) |
|---|---|---|---|
| `collab/replication-shrink`, "degrades a too-deep entry instead of aborting the train before the shrinker" | fail (part 02) | pass 2,656 ms; pass 4,727 ms; fail 5,120 ms; fail 6,736 ms | fail 6,358 ms; pass 2,944 ms; pass 4,978 ms; fail 5,570 ms |
| `task/parked-subagent-session-release`, "drops the interned live inputs once no parked child uses them" (and its subprocess "parked live probe") | fail (part 11) | pass 3,564 ms; pass 3,247 ms; fail 7,308 ms; pass 2,693 ms | fail 4,774 ms; pass 3,093 ms; fail 7,792 ms; pass 2,850 ms |
| `rpc-client.start`, "rejects when RPC process exits immediately" | fail, 5,257 ms (part 08) | pass 4,231 ms; pass 2,544 ms; pass 4,065 ms; pass 3,020 ms | pass 4,827 ms; pass 3,082 ms; pass 3,510 ms; pass 4,515 ms |

The first two fail at `53d7e365` as often as at the head. The third passed every run alone at both commits; round 6 measured the same test at 5,063 ms in a loaded Job.
