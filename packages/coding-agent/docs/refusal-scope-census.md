# Operation-scoped `cyber_policy` refusal handling — census

OpenAI refuses content it flags for cybersecurity risk with the code `cyber_policy`. Each copy of a refused
request sent again adds a refusal to the organization's record, so a refused request must not be sent again.
The rule (INFRA-9170):

> Within one operation, an OpenAI `cyber_policy` refusal skips the operation's remaining OpenAI and
> unknown-family chat candidates. The operation walks on to a candidate of another family if it has one, else it
> ends with the refusal. The refused request is not retried or replayed; nothing outlives the operation, and the
> next operation (the next turn included) goes to the model it asks for.

The mechanism is `packages/coding-agent/src/session/refusal-scope.ts`: an `AsyncLocalStorage` scope per
operation, and one process-wide model-call guard (`installRefusalGuard`, installed once by `AgentSession`). The
guard's `settled` arms the running operation's `openAiFamilyRefused` on a `cyber_policy` refusal from a route the
skip covers (`refusalSkipsRoute`): an OpenAI route, or a chat route whose family the catalog cannot tell. A web
search engine (kind `search`) and an on-device model (api `local-inference`) are of no family the catalog tells,
but never reach OpenAI, so they are not skipped. Two rules hold it together.

## Rule 1 — scopes open only at entry points, always fresh

`runInRefusalScope(fn, scope?)` runs `fn` in `scope` or a fresh scope, shadowing any scope active where it is
called. It is called only at an operation's entry point; nothing else opens a scope. A helper inside an
operation opens none and reads its caller's scope (`activeRefusalScope`). So an entry point started inside
another operation (a turn a compaction lets go on, a timer the turn scheduled) never inherits that operation's
refusal, and its own refusal never reaches it. A task the session schedules to run later (`#schedulePostPromptTask`:
a compaction's continuation, an auto-continue, a queued drain) starts with no scope at all
(`runOutsideRefusalScope`), so it inherits nothing from the operation that scheduled it.

| Entry point                                                                                        | Where it opens its scope                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent turn (its response, its fallback walk across runs, the tools its response calls, the blob-broker image retries) | `Agent.runScope`, set by `AgentSession` to `runInRefusalScope(fn, #turnRefusalScope)`: every run of the agent, its model sends and its tool execution (the read tool's image question, the edit tool's auto-repair, `tts`, any tool that calls a model) runs in the turn's one scope object, reset in place at a new prompt, after each answered turn's tools (`setOnTurnEnd`) and when a run ends with no continuation |
| Title                                                                                              | `utils/title-generator.ts generateTitleOnlineWithModels`, one scope for the walk                                                                                                                                                                                  |
| Memory completion                                                                                  | `mnemopi/backend.ts complete()`, one scope for the walk                                                                                                                                                                                                           |
| Judgment                                                                                           | `judgment/index.ts`, around the candidate walk                                                                                                                                                                                                                    |
| Eval `completion()`                                                                                | `eval/completion-bridge.ts executeCompletion`, around the candidate walk                                                                                                                                                                                          |
| Web search                                                                                         | `web/search/index.ts executeSearch`, around the candidate walk                                                                                                                                                                                                    |
| Compaction command                                                                                 | `session-maintenance.ts`: `compact()` at method offset 0, `runAutoCompaction()` unless it is a method fallback or a route fit's method, `fitContextToRoute()`, and a speculative pre-compaction (`#runSpeculation`)                                               |
| Advisor batch (its sends, its walk and the tools it calls)                                         | `Agent.runScope` on the advisor agent, set to `runInRefusalScope(fn, ActiveAdvisor.refusalScope)` (made fresh per batch in `#resetRecoveryBudgets`): the advisor's whole run runs in the batch's scope, so its tools never read or arm the primary turn's, though its drain starts inside the primary's turn-end hook |
| Advisor overflow compaction                                                                        | `session-advisors.ts #maintainAdvisorContext`, one scope for the candidate walk                                                                                                                                                                                   |
| Commit message                                                                                     | `utils/commit-message-generator.ts generateCommitMessage`, one scope for the walk                                                                                                                                                                                 |
| Image request (`image_gen`)                                                                        | `tools/image-gen.ts`, one scope for the candidate walk                                                                                                                                                                                                            |
| Cache warmer (one warm request per timer firing)                                                   | `sdk.ts` `CacheWarmer.stream`                                                                                                                                                                                                                                     |
| Auto-learn capture (the whole capture run, every send of it)                                       | `sdk.ts createAutoLearnCaptureRunner`, around `captureAgent.prompt`; the capture agent's `streamFn` opens none and reads it                                                                                                                                       |
| `/btw` turn, branch summary, standalone handoff                                                    | `AgentSession.runEphemeralTurn`, `navigateTree`, `handoff`                                                                                                                                                                                                        |

Helpers that read, never open: each compaction method and its summary walk (`#compactWithFallbackModel`, the
automatic summary loop), the turn's retry and fallback runs, a tool that calls a model (it reads its turn's scope),
and `AgentSession.#sideStreamFn` (a compaction command's handoff reads the command's scope; `/btw` and a branch
summary read their own entry point's).

## Rule 2 — a walk never meets the guard

Every candidate walk takes its candidates through one shared filter, which drops a candidate the running
operation's refusal skips before it is tried, checked at each step so a refusal mid-walk drops the later
OpenAI and unknown-family candidates:

- `refusalFilteredCandidates(candidates, modelOf, scope?)` — the for-of walks: title, memory, judgment, eval,
  web search, commit message, image request, `tts` speech, advisor overflow compaction.
- `skipsForRefusal(model, scope?)` — the route choices: the turn's walk (`TurnRecovery.routeRequest` with the
  turn's scope), every side route (`AgentSession.#sideRouteRequest` passes the active scope, so a compaction
  command's summary walks and its handoff choose with the command's refusal, never the turn's), and the advisor
  batch's walk (`#advisorExcludes` with the batch's scope).

The send-time guard (`installRefusalGuard`'s `refuse`) stays as the backstop; within a walk it is unreachable.
Tests register a probe guard before the refusal guard and assert the walk never brings a skipped candidate to
the checkpoint (`image-gen.test.ts`, `advisor-context-maintenance.test.ts`), and the compaction rows assert no
side request is ever made to a skipped route (`agent-session-remote-compaction-cyber-policy.test.ts`).

## Compaction commands

A compaction command is one operation: its first method sends once to OpenAI, and after a refusal every later
method and the handoff choose without the OpenAI and unknown-family routes. An automatic summary walk goes on
to a model of another family if one is configured; a manual summary walk ends with the refusal when its own
first send is refused (it continues only on an auth failure or a `NativeCompactionError`). A handoff chooses its
one route from the turn model's own routes; with no other family among them it ends with the refusal, sending
nothing. A turn's fallback chain that holds another family compacts locally, so it never tries the remote
method.

## What a refusal never writes

- No route cooldown: `TurnRecovery` and the advisor's recovery skip `recordFailure` for a `cyber_policy`
  refusal.
- No usage limit or credential rotation: `recordUsageLimitOutcome` and the advisor's usage path skip
  `markReached`.
- No judgment account rejection: `isAccountRejection(error) && !isCyberPolicyRefusal(error)`.
- No cached native-compaction failure: a speculative pre-compaction's `cyber_policy` refusal is not stored in
  `#failedNativeSpeculation`, so a later command tries its remote method again.
- Image requests keep the provider's error code in their message (`pi-ai/images/shared.ts errorMessage`), so a
  `cyber_policy` image refusal is recognized and arms the walk's scope.

## Deliberately not wrapped

These send paths are not wrapped on their own. Each is a one-model, one-shot or developer-tool path with no
OpenAI/non-OpenAI candidate walk to skip:

- `edit/auto-repair.ts` — one configured model, no family walk. It runs as the edit tool's step, so it is part of
  its turn's operation and reads the turn's scope (see the agent turn row); a `cyber_policy` refusal fails the
  repair.
- CLI/bench entry points that call `runSearchQuery`, judgment or `completion()` directly without a live
  `AgentSession` (no guard installed): the walk keeps its base behaviour.
- `tiny/` local-inference title/judge backends — local models, never OpenAI.
- Other one-model helpers that never walk a chain.
