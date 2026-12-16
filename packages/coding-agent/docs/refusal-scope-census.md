# Operation-scoped `cyber_policy` refusal handling — census

OpenAI refuses content it flags for cybersecurity risk with the code `cyber_policy`. Each copy of a refused
request sent again adds a refusal to the organization's record, so a refused request must not be sent again.
The rule (INFRA-9170):

> Within one operation, an OpenAI `cyber_policy` refusal skips the operation's remaining OpenAI and
> unknown-family chat candidates. The operation walks on to a candidate of another family if it has one, else it
> ends with the refusal. The refused request is not retried or replayed; nothing outlives the operation, and the
> next operation (the next turn included) goes to the model it asks for.

The mechanism is `packages/coding-agent/src/session/refusal-scope.ts`: an `AsyncLocalStorage` scope per
operation, and one process-wide model-call guard, registered once by `runInRefusalScope` before it opens the
first scope. The guard acts only inside a scope and every scope is opened by `runInRefusalScope`, so no entry
point (a session, the standalone web-search CLI, any later one) runs a scope the guard does not enforce, and the
process holds exactly one registration. The guard's `settled` arms the running operation's
`openAiFamilyRefused` on a `cyber_policy` refusal from a route the skip covers (`refusalSkipsRoute`): an OpenAI
route, or a chat route whose family the catalog cannot tell. `settled` runs in the async context of the call it
reports (pi-ai invokes it from a continuation the call registered when it started, or from the call's own
`catch`), so a late result arms the scope its call started in, never the one current when it settles. A web
search engine (kind `search`) and an on-device model (api `local-inference`) are of no family the catalog tells,
but never reach OpenAI, so they are not skipped. Two rules hold it together.

A refusal is recognized by the shared classifiers (`isCyberPolicyRefusal`, `classify`), which read an error's
`code`, its causes and its text. A provider error built from a response body takes its code from one shared reader,
`responseFailure` (`pi-ai/error/http-body.ts`; `responseErrorCode` for the code alone, `responseErrorDetail` for
a one-line reason and code), whatever the HTTP status: a reply that failed at HTTP 200 (`status: "failed"`, or an
`error` object) is a failure with or without a code; the code is `cyber_policy` when the error's message is
OpenAI's refusal sentence, else the error's (`error.code`), else the body's own (`code`). The message itself never
leaves the reader. Every image client (`pi-ai/images/shared.ts imageResponseError`, and the hosted path's HTTP 200
and stream failures), the embeddings, rerank, transcription, video and speech clients, OpenAI grounded web search
(`web/search/providers/openai.ts`) and every search engine's status classification
(`web/search/providers/utils.ts classifyProviderHttpError`, whose message drops the body) carry that code on the
error; an error that keeps the whole body in its text (a search engine's own HTTP error, the native judge) is read
from that text. An OpenAI grounded search failure names a body's `type`, `code` or `param` in its message only
when the value is one the provider knows (a local list; `cyber_policy` by its label); the search summary
(`formatSearchProviderFailure`) and the gateway's status (`classifyGatewayError`: 400, never 401/403 or a 5xx a
client would send again) read a refusal before any status.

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
| Agent turn (its response, its fallback walk across runs, the tools its response calls, the speculative tool work it requests, the hooks around them, the events it emits, the blob-broker image retries) | `Agent.runScope` and `Agent.turnScope`, set by `AgentSession` to `runInRefusalScope(fn, #turnRefusalScope)`: a run opens the current turn's scope at its entry, and everything one turn runs opens the turn's scope current when it starts — each model send, each tool execution (the read tool's image question, the edit tool's auto-repair, any tool that calls a model), the speculative tool work the turn's response requests (`speculative-execution.ts`: the coordinator captures the requesting turn's context when the request opens it, and runs each speculative execution, its stream session and every host callback for it there, wherever they are started from) and every loop callback whatever its name (the loop reads its config through `agent-loop.ts bindTurnScope`'s view, which runs each callback in the current `turnScope` when it is called, keeps each function's own properties such as a dispatch hold's `isClosed`, and never changes the config: context sync and transforms, the before-model-call hooks an extension adds, the tool hooks, the turn-end hook, the queue polls, one set or replaced while the loop runs). Each event the turn emits is delivered in the run's context with the turn's scope the loop read when it emitted it (`agent-loop.ts eventTurnContext`, `Agent.#emit`), not when a listener gets it, and never inside the tool execution or span it was pushed from: `agent_start` in the run's first turn; `turn_end` in the turn that ended, though the session's turn-end hook has already replaced the object; `agent_end` in the object current when the run ended (after an answered last turn, the fresh one no turn uses); a tool's update, whoever sends it and whenever, in the turn that started the tool. Each turn has its own object: the field is replaced at a new prompt, after each answered turn's tools (`setOnTurnEnd`) and when a run ends with no continuation, so work an earlier turn left pending arms that turn's object, never a later one |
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
| Speech request (`tts`)                                                                             | `tools/tts.ts`, one fresh scope for the candidate walk: inside a turn, the turn's refusal does not skip its OpenAI models and its refusal does not reach the turn                                                                                                  |
| Cache warmer (one warm request per timer firing)                                                   | `sdk.ts` `CacheWarmer.stream`                                                                                                                                                                                                                                     |
| Auto-learn capture (the whole capture run, every send of it)                                       | `sdk.ts createAutoLearnCaptureRunner`, around `captureAgent.prompt`; the capture agent's `streamFn` opens none and reads it                                                                                                                                       |
| `/btw` turn, branch summary, standalone handoff                                                    | `AgentSession.runEphemeralTurn`, `navigateTree`, `handoff`                                                                                                                                                                                                        |
| `omp auth-gateway stdio` request naming a model selector                                           | `cli/auth-gateway-stdio.ts createSelectorRouter`, one fresh scope per routed request, shared by its candidate walk and the walk's filter: a refused attempt (the gateway's 400) walks on to a model of another family, and the request ends with the refusal when none is left |

Helpers that read, never open: each compaction method and its summary walk (`#compactWithFallbackModel`, the
automatic summary loop), the turn's retry and fallback runs, a tool that calls a model (it reads its turn's scope),
and `AgentSession.#sideStreamFn` (a compaction command's handoff reads the command's scope; `/btw` and a branch
summary read their own entry point's).

## Rule 2 — a walk never meets the guard

Every candidate walk takes its candidates through one shared filter, which drops a candidate the running
operation's refusal skips before it is tried, checked at each step so a refusal mid-walk drops the later
OpenAI and unknown-family candidates:

- `refusalFilteredCandidates(candidates, modelOf, scope?)` — the for-of walks: title, memory, judgment, eval,
  web search, commit message, image request, speech request, advisor overflow compaction, the stdio gateway's
  selector walk.
- `skipsForRefusal(model, scope?)` — the route choices: the turn's walk (`TurnRecovery.routeRequest` with the
  turn's scope), every side route (`AgentSession.#sideRouteRequest` passes the active scope, so a compaction
  command's summary walks and its handoff choose with the command's refusal, never the turn's), and the advisor
  batch's walk (`#advisorExcludes` with the batch's scope).

The send-time guard (the registered guard's `refuse`) stays as the backstop; within a walk it is unreachable.
Tests record each attempt before it reaches the checkpoint and assert the walk never brings a skipped candidate
there (`advisor-context-maintenance.test.ts` records each compaction attempt; `image-gen.test.ts` shows a met
guard would end the walk, and the walk reaches xAI), and the compaction rows assert no side request is ever made
to a skipped route (`agent-session-remote-compaction-cyber-policy.test.ts`).

## Compaction commands

A compaction command is one operation: its first method sends once to OpenAI, and after a refusal every later
method and the handoff choose without the OpenAI and unknown-family routes. A summary walk, manual or automatic,
goes on past the refusal to a model of another family if one is configured, and ends with the refusal only when
none is left. A handoff chooses its one route from the turn model's own routes; with no other family among them
it ends with the refusal, sending nothing. A turn's fallback chain that holds another family compacts locally, so
it never tries the remote method.

## What a refusal never writes

- No route cooldown: `TurnRecovery` and the advisor's recovery skip `recordFailure` for a `cyber_policy`
  refusal.
- No usage limit or credential rotation: `recordUsageLimitOutcome` and the advisor's usage path skip
  `markReached`.
- No judgment account rejection: `isAccountRejection(error) && !isCyberPolicyRefusal(error)`.
- No cached native-compaction failure: a speculative pre-compaction's `cyber_policy` refusal is not stored in
  `#failedNativeSpeculation`, so a later command tries its remote method again.
- A provider error built from a response body carries the refusal: the body's code through the shared reader
  above (image, embeddings, rerank, transcription, video and speech clients, grounded search, the search engines'
  status classification), or the whole body in its text where the error keeps it (a search engine's own HTTP
  error, the native judge), which the shared classifier reads. So a `cyber_policy` refusal is recognized and arms
  the walk's scope, also one returned at HTTP 200 or named only by its sentence.

## Deliberately not wrapped

These send paths are not wrapped on their own. Each is a one-model, one-shot or developer-tool path with no
OpenAI/non-OpenAI candidate walk to skip:

- `edit/auto-repair.ts` — one configured model, no family walk. It runs as the edit tool's step, so it is part of
  its turn's operation and reads the turn's scope (see the agent turn row); a `cyber_policy` refusal fails the
  repair.
- CLI/bench entry points that call `runSearchQuery`, judgment or `completion()` directly without a live
  `AgentSession` are not exceptions: each opens its scope through `runInRefusalScope`, which registers the guard.
- `tiny/` local-inference title/judge backends — local models, never OpenAI.
- Other one-model helpers that never walk a chain.
