Round 6 of the Oh My Pi member, for this review of `9aa51ddd`.

### Head
- `legion/LINUX-2309-v6` = `c89c7e7b24ce5d8d50dbe960da2824997707256e`: 12 commits on `ba438879` (spike `1c5d4f73aa` and 11 part commits), pushed with lease over `9aa51ddd`. Its tree `6fedcf0b9f` equals the integration commit `471ebc1402` on `legion/LINUX-2309-v6-wip`. Each slice's branch is kept as `legion/LINUX-2309-v6-wip-<slice>`.

### Models that wrote this round
Every part was asked of Claude Opus 5.5 subagents. By their own result records, the gateway served five slices on its fallback `model-gateway/gemini-4-neon:high`: boundary (findings 1, 2, 3, 16), stops (12, 13, 14, 15, earlier 10), advisor (11), startup (5, 8) and cooldowns (6, 10). The slices side (17, 18) and candidates (4, 7, 9), the capture slice and the integration (merges, the test-stub fixes, the print-mode, side-turn and usage-limit fixes, the CHANGELOG, the squash) ran on Claude Opus 5.5. No OpenAI model wrote any part.

### Each finding: its row, whether it failed at `9aa51ddd`, and its fix
Rows are in `packages/coding-agent/test/`. `R6-x` is `model-route-rows-round6-x.test.ts`; `R5` is `model-route-rows-round5.test.ts`. Each slice first committed its rows alone on `9aa51ddd` and ran them there; "fails" names that Job. No finding of the review failed to reproduce. The earlier findings the review marked still open are folded into the new ones as the first column says.

| Finding | Row (file:line at the head) | At `9aa51ddd` (control Job) | Fix at the head |
|---|---|---|---|
| 1 run keeps its route | R6-boundary:71; R5:644 (row 21 rewritten: asserts the compacting run's own requests) | fails (`r6boundary-4`, `linux-2309-omp-test-fwcnz`): routes `[opus, mini, mini]`, want `[opus, opus, mini]`; row 21 `[sol, mini]`, want `[sol, opus]`. Row 21 also fails at `756d44ac` (`r6boundary-2`, `qd88w`) | `#serveRequestedModel` writes nothing while a run is in flight; the `Agent` fixes each run's model (`run.model`) for `getModel` and the tools; prewalk hands off by ending the run at its first write and going on in a new run |
| 2 (= earlier 4) obsolete key-lookup result | R6-boundary:109; R5:157 (row 4 rewritten: asserts the pending run's requests and route before clearing) | fails (`r6boundary-4`): row 4 pending run `[mini]`, want `glm@together`; R6 row `[opus]`, want `[mini]`. Row 4 also fails at `756d44ac` | `#chooseRoute` chooses again when the requested model changed while it awaited |
| 3 fallback made the preference | R6-boundary:138 (extendedContext), :167 (prewalk) | fails (`r6boundary-4`): requested became `gpt-5.6-terra`; prewalk restored `opus` | refits change metadata only (`Agent.refitModel`, same route), the requested model is refitted apart; prewalk saves and restores the requested model |
| 4 per-session candidates | R6-candidates:79 | fails (`r6candidates-1`, `fc2xs`): first session went to `gpt-4o-mini` (C), want `gpt-6.2-sol` | candidates belong to the session (`TurnRecovery.modelCandidates`); `session:list` no longer written to the caller's `Settings` |
| 5 (= earlier 11 default role, earlier 15) declared primary | R6-startup:97 (default role), :118 (task, no source for A); R5:489 (row 15 rewritten: saves A and returns to A) | fails (`r6startup-3`, `hpw5m`): `[sol, sol]`, want `[sol, opus]`; spawn saved `mock/route-b`, want `mock-a/route-a`. Row 15 fails at `756d44ac` (`r6startup-4`, `sh2zp`) | the default role's model is the requested one; a task list's first model resolves over the enabled catalog when it has no credential |
| 6 failed credential | R6-cooldowns:42 | fails (`r6cooldowns-4`, `tz6w6`): `No API key found for anthropic`, routes `[]`, want `[sol]` | the missing-key check passes over the keyless route, not the requested model |
| 7 (= earlier 11 switch, earlier 16 live open) session switch | R6-candidates:97, :116, :144 | fails (`r6candidates-1`): `Could not restore model anthropic/claude-opus-5-5`; routes `[sol]`, want `[opus]`; rollback left requested `gpt-4o-mini`, want `opus` | `switchSession` restores Y's candidates, recorded cooldowns and keyless listed model; a rollback restores requested model, candidates and route together |
| 8 (= earlier 16 late discovery) re-resolve the saved primary | R6-startup:136 | fails (`r6startup-3`): `SessionModelRestoreError: Could not restore model route-rows-late/late-model` | the saved list's first model is resolved at each restore, after extension providers and discovery |
| 9 parked task's candidates | R6-candidates:218 | fails (`r6candidates-1`): `No API key found for keyless-a`, exit 1, no request | a warm revive keeps the transcript's candidates for the model it passes |
| 10 worker deadlines | R6-cooldowns:64 (threads), :102 (transcripts); R5:89 (row 1 rewritten: two joined registries, crossing owner broadcast) | fails (`r6cooldowns-4`): worker sent to Sol; reopened Y sent to Sol; row 1 `[SOL, OPUS, SOL, OPUS]`. Row 1 fails at `756d44ac` (`r6cooldowns-ctl3`, `7bncv`) | a worker's map keeps the later deadline per route; `recordFailure` writes the holding deadline to the transcript |
| 11 (= earlier 14) blocked advisor batch | R6-advisor:57, :88 | fails (`r6advisor-4`, `dfjqf`): the 1 s retry sent the batch to `claude-sonnet-4-5`; A's provider marked once | the batch ends on `ModelCooldownError`, no retry, no provider recovery |
| 12 (= earlier 8) stop to the extension | R6-stops:62 (public `pi.sendMessage`) | fails (`r6stops-2`, `hmc9k`): the extension saw `delivered: true` | `pi.sendMessage` returns a promise that rejects with the structured stop |
| 13 (= earlier 19) first blocked prompt | R6-stops:102 (reopens the file) | fails (`r6stops-2`): no session file on disk | a route-stopped run keeps the session file on disk |
| 14 recovered idle session | R6-stops:125 (steer), :145 (aside) | fails (`r6stops-2`): steer never started; `agent_end` not terminal, no settle | an explicit steer clears the route stop; a route-stopped run promises no IRC resume |
| 15 print mode outcome | R6-stops:199 | fails (`r6stops-2`): printed the earlier reply | print mode reads this prompt's stop, writes its reason to stderr, exits 1 |
| 16 effort of the route | R6-boundary:202, :224, :242 | fails (`r6boundary-4`): `reasoning: high`, want `low`; `disableReasoning: true`, want `false`; receipt `high`, want `low` | a route a choice installs runs at its own effort and reasoning switch; the receipt reads the serving effort |
| 17 side work | R6-side:149 (handoff, branch summary, side turn), :162 (tools for the chosen route) | fails (`r6side-5`, `pl57j`): `[opus]`, want `[sol]`; tools `[]`, want `["note"]` and the reverse | side requests start from the requested model; `buildSideRequestContext` builds for the chosen route |
| 18 summary routes | R6-side:186 (manual, automatic), :231 (earliest deadline) | fails (`r6side-5`): Mini after a 2 s wait, want Sonnet at once; reported Mini's 2 h deadline, want Sonnet's 1 h | one router question over every summary candidate; the earliest deadline is reported |
| earlier 10 terminal result | `model-route-rows.test.ts:363` (row (i)); R5:356 (row 10); helper `terminalTurn` | passes, by design (row (i) passes at every base); passes at `ba438879`, `7f9a840a`, `d7d62f1e`, `756d44ac`, `9aa51ddd`; fails at two mutants of `9aa51ddd` (`-v6-ctl-mutant-1`, repeated same-route requests: `hw7qc`; `-v6-ctl-mutant-2`, failure dropped after `message_end`: `9kncf`), where the old rows passed | test change only |
| R5 rows the review named (7, 13, 22) | R5:253 (row 7 asserts the record took effect), R5:426 (row 13: key resolves after the Stop), R5 row 22, RPC case (checks `route` and `retryAtMs` directly) | pass at `9aa51ddd` (the review marks 7, 13, 22 fixed there); each fails at `756d44ac` (`7bncv`, `ztwqs`) | none needed |
| Writers note: advisor promotion | R6-advisor:124 | fails (`r6advisor-4`): a move announced from `claude-opus-5-5`, which never served | `#setAdvisorModel` removed; promotion writes only the advisor's requested model |
| Writers note: worker handles | R6-candidates:171 | fails (`r6candidates-1`): both handles report the serving `opus` as requested | handles publish `requestedModel` |
| Writers note: auto-learn capture | R6-capture:54, :67 | fails (`r6capture-ctl-1`, `96dqd`): no wait (guard refusal), and a call to cooling Sol | the capture agent's route hook is the router's answer for the source route (`AgentSession.chooseReplayRoute`) |
| Review note: child `@upstream` | R6-startup:163 | fails (`r6startup-3`): child got `glm-4.7`, want `glm-4.7@cerebras` | the child inherits the requested model with its routing |


### Writers of the requested model and of the serving route at the head
Line numbers are at the head `c89c7e7b24`. `src/` is
`packages/coding-agent/src/`; `agent.ts` is `packages/agent/src/agent.ts`.

**Requested model (`AgentSession.#requestedModel`).**
- `src/session/agent-session.ts:3205`: construction, from the model startup, a task spawn or a resume chose (`sdk.ts`,
  no startup chain walk: a default role's model and a list's first model are requested with or without a key).
- `:5220` `#setModelWithProviderSessionReset`: the one setter of a person's, an extension's, prewalk's, a plan
  handoff's or a resume's choice (`model-controls.ts` setters, RPC `set_model`, `switchSession`).
- `:17595`: a reload of the same transcript on the route that serves it (writes only the requested model; the route
  stays until the next run's hook).
- `:17777`: a rolled-back `switchSession` restores the requested model (with its candidates, `:17778`).
- `:9461`, `:16406`, `:16414`, `:19699`: metadata refits of the requested model's own row (same route, only its
  context window); never the serving route written into the requested field (finding 3).
- Advisors (`advisor.requested`): setup `src/session/session-advisors.ts:1722`; context promotion `:2459` (writes only
  the requested model; finding 11's writer row).

**Serving route (a live agent's `state.model`).**
- Router, once per run: `agent.ts:1629` (`Agent.#chooseRunRoute`, the route hook's answer, installed at
  `src/session/agent-session.ts:4324`, advisors `src/session/session-advisors.ts:1734`, the auto-learn capture
  `src/sdk.ts:2044`). The run keeps it: the loop reads the run's own model, not the live field (finding 1).
- Router, between runs: `src/session/agent-session.ts:5240` (`#serveRequestedModel`, `ModelRouter.chooseNow`, with that
  route's effort); it writes nothing while a run is in flight (`:5236`).
- Rollback of an uncommitted `switchSession`: `:17782` puts back the route the router chose for this transcript before
  the switch, together with the requested model and candidates (finding 7).
- Same-route metadata refits only (`Agent.refitModel` refuses a model of another route, `agent.ts:1757-1763`):
  `src/session/agent-session.ts:9472` (lazy local context), `:16404`, `:16426` (context-window policy), `:19707`
  (discovery rebind), `agent.ts:1783` (model resolver).
- Initialization: the `Agent` constructor's `initialState.model` (session from `sdk.ts`; advisors
  `src/session/session-advisors.ts:1349,1485,1713`).
- `agent.ts:1747` is `setModel`'s own body.
- `src/collab/guest.ts:862`: a collab guest's replica agent, whose loop never runs (the host's router chose the route
  it mirrors; the replica sends no request).
- Removed this round: `agent-session.ts` old `:5132` during a run (now `:5240` between runs only), old `:9312`,
  `:16233`, `:19464` (now same-route refits), old `:17386` (now requested only), old `:16244` (refit no longer writes
  the requested model), `session-advisors.ts` old `:2018` `#setAdvisorModel` (gone) and `:2473-2475` (requested only).

**Provider requests and pi-ai's call guard.** `installModelCooldownGuard` (`src/session/agent-session.ts:4323`) and
`installCyberPolicyGuard` (`:4320`) put the guard in pi-ai's `stream`, `streamSimple`, `complete` and `completeSimple`
for every caller of the session tree: the session's runs, its side stream (handoff, branch summary, `/btw`, compaction
summaries, each routed by `#chooseSideRoute`), advisors, task subagents, the auto-learn capture, and the direct
`completeSimple` callers (titles, commit messages, memories). Remote compaction POSTs check it themselves
(`packages/agent/src/compaction/openai.ts:916,1092,1186,1236`, `compaction-v2-streaming.ts:301,465`).

### Full run at the head (`c-member-tests`)
| Job | Files | Pass | Fail | Skip | check:types |
|---|---|---|---|---|---|
| `r6sq-rows` (`linux-2309-omp-test-rgb7d`) | the 12 row files | 111 | 0 | 0 | not run |
| `r6sq-list-00` (`wlg47`) | 66 | 966 | 0 | 6 | not run |
| `r6sq-list-01` (`qx4zm`) | 55 | 962 | 0 | 0 | not run |
| `r6sq-list-02` (`2s78f`) | 61 | 496 | 0 | 7 | not run |
| `r6sq-list-03` (`2xhd6`) | 60 | 906 | 0 | 83 | exit 0, 5,582 files |

The list is `make-list.sh` at the head: 242 files, every test file of `packages/coding-agent` and `packages/agent` that the member adds or changes against `ba438879`, and the existing test files of the walk, retry, fallback, compaction, advisor, startup and `cyber_policy` areas; the row files are among them. All 242 files: 3,330 pass, 0 fail, 96 skip; every row passes.

### Controls (Verification v10, five bases)
Each control is its base's tree plus the head's 12 row files and 3 row helpers (`make-ctl.sh`), run on those 12 files:

| Base | Control branch, commit | Job | Pass / fail | What Verification v10 requires, and what the Job shows |
|---|---|---|---|---|
| `ba438879` (sami base) | `-v6-ctl-ba438879` `3fe157426f` | `r6ctl-ba438879` (`linux-2309-omp-test-rpjjw`) | 4 / 107 | rows (a)-(g), (j) and the open items fail (main file 1 pass, 17 fail); row (i) passes |
| `7f9a840a` (round 3, old natives) | `-v6-ctl-7f9a840a` `1c927bc01d` | `r6ctl-7f9a840a` (`nqclc`) | 15 / 96 | all 14 round-3 rows fail; row (i) passes |
| `d7d62f1e` (round 4, old natives) | `-v6-ctl-d7d62f1e` `0fb280230a` | `r6ctl-d7d62f1e` (`m29g9`) | 18 / 93 | all 17 round-4 rows fail; row (i) passes |
| `756d44ac` (round 5) | `-v6-ctl-756d44ac` `d584d28ebd` | `r6ctl-756d44ac` (`f824h`) | 32 / 79 | 22 of 24 round-5 rows fail, the rewritten rows 1, 4, 7, 13, 15, 21, 22 among them; row 10 passes by design, as row (i) does; row 17 passes, as in round 5 (it did not reproduce there); row (i) passes |
| `9aa51ddd` (round 6) | `-v6-ctl-9aa51ddd` `da330e8a7e` (new) | `r6ctl-9aa51ddd` (`bt7bn`) | 70 / 41 | all 38 round-6 rows fail; of the round-5 rows, the rewritten rows 1, 4 and 21, whose findings are still open at `9aa51ddd`, fail, and rows 7, 13, 15, 22, whose findings the review marks fixed there, pass; row (i) and the main file (18) pass |

### Existing tests outside the list
Every other test file of `packages/coding-agent` and `packages/agent` (2,316 files) also ran at the head, in 14 Jobs `r6sq-rest-00` to `-13` and `r6sq-hangers`. That run found member regressions the list did not hold: 13 test files and fixtures whose model-registry stubs lack the router's cooldown read (`selectorSuppression`), three tests that counted key reads or pinned when a parked steer is taken, and one print-mode path. Each passes at `ba438879`; each is fixed at the head. What still fails at the head:
- In `ba438879` too: `launch/broker-persist-backoff`, `cli/worktree-add-interrupt`, `tools/sqlite`, `write-read-projection`, `tools/chromium-probe` (environment of the Job).
- `security/coordinator.test.ts`, "ends only the agents the scan spawned": the scan's reviewer subagent is spawned but never registers under the scan's agent. It fails at `9aa51ddd` too and passes at `ba438879`: a member regression older than this round, not yet fixed.
- Timing near bun's 5 s limit: `rpc-client.start` "rejects when RPC process exits immediately" (5,063 ms in `r6sq-timeouts`; 3,686 ms at `ba438879`; 2,823 ms at an earlier integration commit), `setup-cli` and `rpc-builtin-origin` once each in a loaded Job, passing alone.
- Part `r6sq-rest-11` had not reported when this was written.

### Not asked here
`c-verdict`: the verdict of record goes to a reader of a family that wrote no part (dispatch://LINUX-2309/comment/f7dd2686-7cff-423a-b45c-f31e8132cc07). gemini-4-neon wrote parts of this round as well as Claude Opus 5.5.
