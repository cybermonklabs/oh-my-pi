Triage of the open findings at `e23d9142`: the 20 new findings and earlier findings 15 and 17 of this review, plus the six blocking findings of GPT-6.1 Sol's verdict (dispatch://LINUX-2309/comment/2fb0c639-da70-4299-8918-72c9ad1ae474, S1-S6). No source was changed, and nothing was pushed to `legion/LINUX-2309-v6`.

### How the classes were decided
- **Rows:** `legion/LINUX-2309-v7-rows` = `31bb6260be` adds seven row files to `e23d9142`, `packages/coding-agent/test/model-route-rows-round7-{startup,boundary,runs,side,stops,sola,solb}.test.ts` (`R7-x` below). Each row fails at `e23d9142` for its finding's reason.
- **Base control:** each row was run again at `ba438879`, the code before the member, on the control `legion/LINUX-2309-v7-ctl-ba438879` = `8b05949fe4`. That control is `ba438879`'s tree plus the same row files.
- **Classes:**
  - **REGRESSION:** the row fails at `e23d9142` and passes at `ba438879`, so the member broke it.
  - **PRE-EXISTING:** the row fails at both for the same reason.
  - **NEW-API:** the row fails at the base only because the behaviour it checks does not exist there, such as a requested model apart from the serving route, route stops, candidate records, a promise from `pi.sendMessage`, or a route fixed for a run. Where the scenario exists at the base, a second outcome-only row checks what a user sees, and that row's class counts.
  - **NOT REPRODUCED:** the row passes at `e23d9142`.

**Combined Jobs.** All 43 rows ran in one Job at each commit:
- **`e23d9142` rows (`r7all-head`, `linux-2309-omp-test-qpfxs`):** 1 pass, 42 fail. The pass is the E15 variant below.
- **`ba438879` control (`r7all-base`, `linux-2309-omp-test-pkvt4`):** 29 pass, 14 fail.

Each slice first ran its own file at both commits, and those results agree. The slice Jobs and failure messages are in `notes/round7-results.md` on `legion/LINUX-2309-v6-notes`.

### Per finding
| Finding | Row (file:line) | At `e23d9142` | At `ba438879` | Class | Path |
|---|---|---|---|---|---|
| 1 consult keeps its own list | R7-startup:213 | fail: the copied conversation reaches `mock/route-b` | pass | REGRESSION | task subagent: a consult (`runSubprocess` with a forked prepared session) |
| 2 startup scope at admission | R7-startup:115 | fail: first prompt to C (`gpt-4o-mini`), outside `enabledModels` | pass | REGRESSION | main session: `createAgentSession` with `enabledModels` |
| 4 destination branch's list | R7-startup:154; outcome R7-startup:171 | fail: switch serves the sibling branch's C | :154 fail (no candidate records); :171 pass, never sends to C | REGRESSION (:154 NEW-API) | main session: `switchSession` (RPC `switch_session`, resume picker) |
| 5 effort suffix on restore | R7-startup:185 | fail: `[A@cerebras:max, B]` candidates dropped, nothing sent | fail: the base keeps no list candidates across a switch | NEW-API | main session: `switchSession` / warm revival |
| 6 keyless default reopens | R7-startup:132 | fail: `SessionModelRestoreError` at `src/sdk.ts:3456` | pass | REGRESSION | main session: headless resume, `createAgentSession` on the saved file |
| 7 plan-yolo ends the planner run | R7-runs:77 | fail: the implementation requests go to the planner (Sol); the notice names Opus | pass | REGRESSION | main session: plan mode with `planYolo`, the proposal tool |
| 8 deferred context promotion | R7-runs:136 | fail: a 15,180-token request to Sonnet's 4,000-token window | pass | REGRESSION | main session: `contextPromotion` mid-run |
| 9 refit replaces an admitted SDK route | R7-boundary:191 | fail: the run's second call goes to `@google-ai-studio` | fail: same outcome, but every mid-run write switched the route at the base | NEW-API (a route fixed for a run) | SDK caller: `Agent.setModelResolver` mid-run |
| 10 superseded side choice | R7-side:238 | fail: `/btw` goes to Sol after Mini was chosen | pass (the base sends `/btw` to serving Opus) | REGRESSION | side request: `runEphemeralTurn` |
| 11 no-route side request | R7-side:297 | fail: the handoff spends Sol's fail-closed reserve | pass (the base throws on keyless Opus before sending) | REGRESSION | side request: `handoff` |
| 12 over-cap summary routes | R7-side:331 (deadline), :362 (no cooldown) | :331 fail: reports DeepSeek's deadline; :362 fail: summary sent to over-cap DeepSeek | :331 fail (no side router at the base); :362 fail, same three over-cap calls | PRE-EXISTING (:331 NEW-API) | compaction summary: manual `compact` with a low effort cap |
| 13 unavailable summary model | R7-side:391 (keyless A), (cooling A) | fail: B's 40 s `Retry-After` abandoned under the 30 s cap | keyless A pass (B waited 40 s); cooling A fail (no summary cooldowns at the base) | REGRESSION (cooling variant NEW-API) | compaction summary: automatic compaction |
| 14 fallback receipt bound to its run | R7-runs:176 (main), :212 (task) | fail: receipt `isFallback: false`, no fallback success event | fail: the base attributes B's answer to C, `isFallback: false` | PRE-EXISTING | main session `setModel` mid-run; task subagent receipt |
| 15 ACP notified of a requested change | R7-boundary:232 (ACP), :280 (session event) | fail: no `config_option_update`, no `model_changed` | pass | REGRESSION | ACP host `setSessionConfigOption`; main session subscribers |
| 16 cache check on the probe's route | R7-side:518 | fail: the completion probe goes to uncached Sol | pass (the base probes cached Opus) | REGRESSION | task subagent: completion probe (`runEphemeralTurn`) |
| 17 attachment and vision provider | R7-boundary:310 | fail: the image is described for `gpt-4o-mini` although `gpt-4o` serves | pass | REGRESSION | main session: `prompt` with images after a choice during a run |
| 18 startup-handler delivery cycle | R7-stops:140 | fail: `resources_discover` handler timed out after 30,000 ms | pass (0.7 s) | REGRESSION | extension: `initializeExtensions` in print and RPC startup |
| 19 the extension's own stop | R7-stops:180; outcome R7-stops:193 | fail: promise rejects with the other prompt's stop; the host reports a failed send for an answered turn | :180 fail (`sendMessage` returns nothing); :193 pass | REGRESSION (:180 NEW-API) | extension `pi.sendMessage` with `triggerTurn`; print and RPC host error report |
| 20 terminal end before an admitted aside | R7-stops:203 | fail: a terminal `agent_end` precedes the aside's run | pass | REGRESSION | main session: `sendCustomMessage` aside with `triggerTurn`; `agent_end.isTerminal` |
| E15 print mode, several inputs | R7-stops:250 (then `/note`), :290 (then a prompt that runs) | :250 fail: prints an earlier reply, exit 0; :290 pass | pass, pass | REGRESSION (:290 NOT REPRODUCED) | print host: `runPrintMode` |
| E17 side content for its route | R7-side:591 (image), :703 (descriptions), :791 (dialect, cross-model), :809 (dialect, same model) | all fail | :591, :703, :791 pass; :809 fail, the same native tool history | REGRESSION (:809 PRE-EXISTING) | side request: `runEphemeralTurn` / `buildSideRequestContext` |
| S1 child keeps the parent's candidates | R7-sola:216 (cooling A), :228 (keyless A), :240 (spent A) | fail: the child stops on A | :216 fail (no candidate list at the base); :228 and :240 pass, the child reaches B | REGRESSION (:216 NEW-API) | task subagent inheriting the parent's model (task tool, `runSubprocess`) |
| S2 stop for a steer queued during the choice | R7-solb:178; outcome R7-solb:197 | fail: the steer gets no `prompt_result`; the session never settles | :178 fail (no route stop at the base); :197 pass | REGRESSION (:178 NEW-API) | main session via the RPC host: `prompt` with `streamingBehavior: "steer"` |
| S3 edit and file-display formats | R7-sola:255 (Sol to DeepSeek), :279 (DeepSeek to Sol) | fail: the tools keep the requested model's edit schema | pass | REGRESSION | main session tools: `edit` and `read` formats after a fallback |
| S4 advisor context fit | R7-solb:210 | fail: a 2,706-token advisor request to a 1,000-token route | pass | REGRESSION | advisor: context promotion, then the batch's route hook |
| S5 effort cap on the requested route | R7-sola:305 | fail: turn 2 goes to DeepSeek above the low cap | pass | REGRESSION | SDK caller: a held list with a low effort cap |
| S6 fallback attribution, idle route | R7-solb:243; outcome R7-solb:263 | fail: Opus served for requested Sol with `isFallback: false` | :243 fail (no requested model at the base); :263 pass, served the chosen Sol | REGRESSION (:243 NEW-API) | main session `servingModel`; task receipt |

### Counts by finding (28)
- REGRESSION: 23 (1, 2, 4, 6, 7, 8, 10, 11, 13, 15, 16, 17, 18, 19, 20, E15, E17, S1, S2, S3, S4, S5, S6).
- PRE-EXISTING: 3 (3, 12, 14).
- NEW-API only: 2 (5, 9).
- NOT REPRODUCED: none as a finding; one variant of E15 (a second input that runs) passes at `e23d9142`.

### What the findings got wrong or left out
- **Finding 10 and 16:** they need B to be admitted directly, with A already cooling when the run began. After an in-turn failure on A, the turn holds A out of side routing until it ends.
- **Finding 12:** the base already sent summaries to an over-cap role model (PRE-EXISTING). Only the member's deadline comparison lets that model's cooldown decide the stop (NEW-API).
- **Finding 13:** it also holds with a keyless first summary model, a REGRESSION: the member replaced the index loop with a "some candidate untried" test that counts skipped models.
- **Finding 19:** it also hits a `triggerTurn` aside's own send, which rejects with another run's stop.
- **E17:** owned-dialect history is sent as native tool calls on a same-model GLM session at the base too (PRE-EXISTING). Routing a side turn to another model newly exposes it.
- **S1:** at the base, a plain `--model A,B` with cooling A did not serve on B at all, so that trigger is NEW-API. The keyless and spent-usage triggers did route the parent to B, and there the child inherited B; those are REGRESSIONS.

### Who wrote the rows
Claude Opus 5.5 subagents were asked. The gateway served the startup, boundary, runs, side, sola and solb slices on its fallback `model-gateway/gemini-4-neon:high`; the stops slice and this integration ran on Claude Opus 5.5.
