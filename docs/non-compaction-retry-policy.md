# Non-compaction auto-retry policy

This document describes the standard API-error retry path coordinated by `AgentSession` and implemented by `TurnRecovery`.

It explicitly excludes context-overflow recovery via auto-compaction. Overflow is handled by compaction logic and is documented separately in [`compaction.md`](./compaction.md).

## Implementation files

- [`../packages/coding-agent/src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts)
- [`../packages/coding-agent/src/session/turn-recovery.ts`](../packages/coding-agent/src/session/turn-recovery.ts) — retry classification, backoff, credential rotation, and model fallback
- [`../packages/coding-agent/src/session/model-router.ts`](../packages/coding-agent/src/session/model-router.ts) — the model that serves a run, and the record of cooling models
- [`../packages/coding-agent/src/session/model-cooldown-guard.ts`](../packages/coding-agent/src/session/model-cooldown-guard.ts) — holds the requests beside a run to a cooling model
- [`../packages/coding-agent/src/session/settings.ts`](../packages/coding-agent/src/session/settings.ts) — `retry.*` setting definitions
- [`../packages/coding-agent/src/modes/controllers/event-controller.ts`](../packages/coding-agent/src/modes/controllers/event-controller.ts)
- [`../packages/coding-agent/src/modes/controllers/input-controller.ts`](../packages/coding-agent/src/modes/controllers/input-controller.ts)
- [`../packages/coding-agent/src/modes/rpc/rpc-mode.ts`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts)
- [`../packages/coding-agent/src/modes/rpc/rpc-client.ts`](../packages/coding-agent/src/modes/rpc/rpc-client.ts)
- [`../packages/coding-agent/src/modes/rpc/rpc-types.ts`](../packages/coding-agent/src/modes/rpc/rpc-types.ts)

## Scope boundary vs compaction

Retry and compaction are checked from the same `agent_end` path, but they are intentionally separated:

1. `agent_end` inspects the last assistant message.
2. Terminal-stop recovery, request-body timeout recovery, Fireworks Fast fallback, and `TurnRecovery.isRetryableError(...)` run before the ordinary bottom-of-turn compaction check. Active goal-mode maintenance may check compaction earlier.
3. If retry is initiated, compaction checks are skipped for that turn.
4. Context-overflow errors are excluded from retry classification by `AIError.isContextOverflow(...)`.
5. Overflow therefore reaches `SessionMaintenance.checkCompaction(...)` instead of the standard retry.

So: overload/rate/server/network-style failures use this retry policy; context-window overflow uses compaction recovery.

### Responses request-body-read timeout exception

An exact OpenAI Responses HTTP 408 whose error text says `Timed out reading request body` is special only when the provider recorded that the **actual submitted request** was a full replay, not a `previous_response_id` delta. The transport surfaces that full-replay case after the first response. Delta and unknown/legacy request shapes retain ordinary transport retry behavior: mutating history after a delta can force a larger full replay, so automatic local elision must not infer safety from the diagnostic alone. Before any full-replay recovery, the session preserves the normal replay-safety veto and retry budget, requires enabled compaction with `shake` in `compaction.methodOrder`, then performs one conservative, artifact-backed local `shake elide`. The one-shot marker is scoped to the logical prompt sequence and is cleared by any turn that produced output, so a long prompt that keeps making progress can recover a later timeout over its newly grown history while back-to-back timeouts still get exactly one changed request; prompt generation remains the cancellation/session-transition fence. A retry occurs only when that operation rewrote eligible history; disabled, no-progress, artifact-save failure, cancellation, an exhausted retry budget, or a second matching error terminates the turn without an unchanged replay.

Automatic request-body-timeout recovery elides only eligible tool-result text. It never rewrites assistant/user text, fenced/XML blocks, reasoning, images, or native Responses replay payloads; a session with no eligible tool result terminates rather than submitting another unchanged request.

This is not context-overflow or payload-rejection handling and does not establish a provider byte limit or gateway cause. It never walks configured compaction methods, so it does not select remote compaction, handoff, or snapcompact; ordinary 408/429/5xx retries remain unchanged.

## The model that serves a run

A session holds two models. The **requested model** is the one a person, a setting, an extension, prewalk, a context promotion or a resume chose, with its thinking level; a host that writes the agent's model itself (`session.agent.setModel`) asks for that one. The **serving model** (`session.model`) is the one a run's requests go to: the requested model, or a fallback of it. Only the router (`ModelRouter`) puts a fallback there, so a fallback is never saved as the session's choice.

The agent asks the session once per run, before the run sends or records anything, which model serves it (`Agent.setRouteHook`), and every request of the run goes there. The router takes the requested model, then the entries of its `retry.fallbackChains` chain and of those models' own chains, and answers with the first that:

- the turn has not left already (a model whose retries failed, the requested one included; a model that refused the content, also under another name: on another provider, in another spelling or on another route of it (`productIdentityKeys`); a provider whose quota a long usage limit spent),
- has a thinking level within the session's ceiling,
- holds the conversation in its context window. The requested model and the one that serves compact when they do not; another fallback is taken over its window only for a new turn that no fitting model can serve, with automatic compaction on,
- is not cooling,
- passes `retry.usageAwareFallback`: a fallback, or the requested model on its return, gets no request once every account of it has spent its usage; at the reserve, or held by a policy block or a rejected login, it serves only when no model after it can, and
- has a credential.

When every candidate cools, the run waits for the soonest cooldown if it ends within `retry.maxDelayMs`. Past that bound the run records its input, sends nothing and ends with an error turn; its `agent_end` carries `stop: { code: "model_cooldown", reason, retryable: true, route, retryAtMs }`. When no candidate may serve and none cools, the code is `no_route`, which is not retryable. Either stop comes with an error notice from `model-router` that gives its `reason` whole; the TUI shows it even where the error turn's banner shows a label instead (a usage limit's). A candidate passed over for its credential alone still serves as a last resort, and its request fails with the missing key.

A subagent's run that ends with `model_cooldown` hands the IRC messages (from peers, and from its parent) that no request has answered since the subagent's last reply back to the IRC bus: those the run took, and those its transcript took without a turn, as when a prompt typed into the subagent took them in. The bus delivers each again once `retryAtMs` passes, in the order they were sent, which revives the subagent if it parked meanwhile, so the subagent answers them then. A run that the cooldown stops again hands them back again. When the bus cannot deliver a message then (the subagent was removed, or another subagent took its name), it tells the sender that nobody answered it. A broadcast leg keeps the broadcast's rule: it starts no agent, so the bus delivers it to an idle subagent with no turn, and does not deliver it to one that parked, was stopped or was removed meanwhile; it tells the sender so, in the sender's conversation with no turn. The main session keeps such messages in its transcript, and its next prompt reads them.

A run in flight is judged the same way before each new turn, so a model that another session cools gets no further request from it: the run ends at that turn boundary, with its tool results recorded, and the next one goes on on a fallback, waits for the soonest cooldown, or ends with `model_cooldown`.

A session's own rate limit (HTTP 429 that is no usage limit) does not move it to another model while its context is past `retry.rateLimitFallbackMaxContextTokens`: that model would have to write the whole context to its prompt cache. The turn is retried on the same model, within `retry.maxRetries` and `retry.maxDelayMs`, and then ends with the provider's error. The bound judges only that failure: a model that another session of the process cooled is passed over whatever the context, and other failures move such a session as they move any.

### Return to the requested model

A session on a fallback goes back as soon as the requested model can serve again: at the next prompt, or inside a run at the next turn. The run that served the fallback ends at that turn boundary, with its tool results recorded and no new request, and the session goes on in a new run on the requested model. Hosts see one prompt: the first run ends with `agent_pause` (on the RPC and JSON wires `agent_end` with `isTerminal: false` and `yielded: false`; for extensions `agent_end` with `willContinue: true`), and `prompt_result` comes once, at the end. A reply that is still open (after `pause_turn`, or cut at the output limit) is finished on the model that began it. A model picked during a run takes effect the same way, at the next turn.

The retries of a failed turn are that same turn, so none of them goes back, even when the requested model's cooldown ends between two of them: a chain whose models all fail ends the turn instead of starting over. After a long usage limit alone, when the chain has no model left, the turn goes on with the first of the models it left that stops cooling, within `retry.maxDelayMs`.

With `retry.usageAwareFallback`, the return also waits while a report shows the requested model's usage spent or at the reserve. `retry.fallbackRevertPolicy: never` keeps the session on the fallback that serves.

### Telling the model

With `retry.fallbackNotice` on, the context gets one hidden notice once a turn was served on another model than before: which model serves, which one it stands in for, and the failure behind the move. The return to the requested model gets one too. The notice goes with the next request the session makes anyway (the run's next one, a steer, a follow-up, or the next prompt) and starts no turn.

### Cooldowns

A failure that ends the retries on a model cools it: for the time the provider stated, else for the backoff its error text reads as, else for 5 minutes, as for a refusal. Of two cooldowns of one model the later end stands. A cooldown ends at its time only: no prompt, model pick or catalog refresh lifts it.

Every session of the process reads one record, so a model that failed for one agent is passed over by the others. The record names the kind of failure (`rate limit`, `overloaded`); the provider's text stays with the session whose request failed. Worker threads send their cooldowns to the main thread and keep its answer. The session that recorded a cooldown writes it to its transcript (`model-cooldown`), so a resume in a new process keeps it.

A cooldown whose end no provider stated is a guess, that of a usage limit without a time included. It steers a session to another model, and holds none that has no other model to go to or to wait for, such as one whose fallbacks have no key: that session's requests go out at once, whichever session failed. An end the provider stated (a time in the error, a reset in a usage report) holds such a session too, also the one whose own failure recorded it. Its next prompt waits for that end within `retry.maxDelayMs`; past it, the prompt sends nothing and ends with the stop `model_cooldown`, which names the model and the time. One stated end holds no session that asks for the model: that of a usage limit in a session whose chain names no other model, since the account can be free sooner, by a saved reset or a top-up.

`/pause` can hold a run while its model starts to cool. A run paused before it starts chooses its route after the pause. A request held later, a provider's own repeat of a failed one included, is asked about again when the pause ends: when its model cools by then, it is not sent, and the session goes on in a new run on the route the router chooses now. No retry is counted for it, and the transcript keeps nothing of the request.

A cooldown holds the requests beside the runs too, whichever caller makes them: titles, `/btw`, compactions, handoffs, branch summaries, judges, advisors, and an extension's own `completeSimple`. Such a request sends nothing and ends with the error `The route is cooling; no request goes to <model> until <time> (<cause>).` Its reply carries `heldByModelCallGuard: true`; it is not retried and does not count as a failure of the provider. A caller with a next model of its own (a title, a judge, an automatic compaction, an advisor with a chain) goes on to that one. A guess holds a request to the model the session asks for only while its chain names another model to go to or to wait for, with a key or without one. Image, speech, video, embedding, rerank and web-search requests are not held.

## Retry classification

A classifier refusal gets at most two unchanged resends on each model, within `retry.maxRetries` and with no delay, before the fallback walk; the model cools only once the walk leaves it, for 5 minutes from its last refusal. The unchanged mid-stream `reasoning_extraction` resample uses that same per-model allowance, not an additional retry. The repair that removes demoted reasoning changes the request and consumes no unchanged resend; it runs before unchanged resends and keeps its existing trigger, session lifetime and retry-budget checks. Neither refusal repair nor resampling overrides an account-policy denial: without a successful credential or model switch, that denial remains terminal. An advisor sends its two unchanged resends before stripping the primary's reasoning.

`TurnRecovery.isRetryableError(...)` requires all of the following:

- assistant `stopReason === "error"`
- message is **not** context overflow
- not a usage-preflight block, the specially handled full-replay Responses body-read timeout, or an Anthropic HTTP 400 rejecting mutation of latest-assistant thinking
- one of:
   - the stop is a classifier refusal (`stopDetails.type` is `"refusal"` or `"sensitive"`)
   - the error is an account-scoped policy denial eligible for credential rotation
   - the normalized `AIError` classification is retryable (including stale Responses replay, transient transport/provider failures, and usage limits)

Retry classification runs through `AIError.classifyMessage(...)`, using the persisted `errorId`/status when present and augmenting it from provider-aware message classification. It is not solely a regex policy, although legacy/string-only provider failures still use text classification.

Retry additionally requires no replay-unsafe output: committed non-whitespace visible text, images, tool calls, and Anthropic server-tool blocks normally prevent replay. Thinking-only and whitespace-only partials are safe to discard and retry. Classifier refusals use the same veto.

There is one proven-unexecuted-tool exception for classifier refusals, malformed-function responses, and retryable failures: every emitted call must have a later synthetic result with `details.executed === false`, with no images, server tools, or committed text. Any real result or missing proof retains the veto. Recovery preserves these assistant/result pairs so continuation can reissue the unexecuted calls.

Current retryable categories include:

- transient transport/envelope failures, including Anthropic stream-envelope failures before `message_start`
- overloaded/provider-returned-error wording
- rate limit / usage limit / too many requests
- HTTP-like server classes: 429, 500, 502, 503, 504
- service unavailable / server/internal error
- provider-suggested retry wording, including OpenAI `retry your request` failures
- network/connection/socket failures, refused/closed connections, upstream connect/reset-before-headers, socket hang up, timeout/timed out, fetch failed, terminated, retry delay wording, and unexpected socket close messages
- an `apiKey` command that produced no key ([command-resolved secrets](./models.md#command-resolved-secrets)): the wait is what is left of the command's 30 s failure backoff, so each retry runs the command again
- premature upstream WebSocket closure before `response.completed`, including gateway `stream_incomplete` failures delivered inside an HTTP 200 SSE response; terminal HTTP client errors and replay-unsafe output still prevent retry

The normalized classifier recognizes the transient categories above from structured flags/status and provider-aware text patterns. Classifier refusals remain a separate typed `stopDetails` decision.

Beyond `isRetryableError(...)`, empty generic aborts may enter the same retry engine when no user, dispose, or streaming-edit-guard abort is in progress. An interrupted turn whose tool calls already have matching results can also be continued safely: the failed assistant/tool-result sequence is preserved so completed side effects are not replayed. Resolved stream stalls and HTTP/2 stream resets (`NGHTTP2_INTERNAL_ERROR`, `NGHTTP2_REFUSED_STREAM`, `HTTP2StreamReset`) use the same preserve-and-continue path. Cursor idle-stall recovery continues after every emitted tool call has a result; the Connect stream is already closed by the idle abort. An HTTP/2 RST is the same: the stream is already dead. A text-only turn (no tool calls) that fails mid-stream after its reply text rendered cannot be replayed without duplicating that text, so it keeps the partial turn and continues with a developer reminder (`stream-stall-continue.md`) to resume where it stopped, up to 3 attempts per prompt while auto-retry is enabled (`TurnRecovery.handleCommittedTextStreamStall`).

A 429 that carries `x-should-retry: false` moves to the next model of the chain at once. With no other model to serve it, the turn waits on its own model, for the time the 429 states or, without one, for the usual window of a rate limit (about 30 s), within `retry.maxRetries` and `retry.maxDelayMs`. A server error with that header ends it.

Non-retryable hard errors may consult a configured fallback chain when switching models is the recovery; without a successful switch they do not back off and retry the same failing model. `retry.fallbackOn` narrows which errors consult a chain: `usage-limit` keeps every other error on the current model (retryable ones back off and retry until the budget runs out, hard errors surface), and `except-usage-limit` keeps usage limits off the chain. Fireworks Fast-to-base degradation is an intrinsic one-shot safety net and can run even when `retry.enabled` is false.

Malformed-function failures that cannot replay their committed text preserve the turn and append a corrective reminder, capped at three continuations per prompt. These terminal-stop continuations are separate from the standard retry lifecycle.

A rate limit (HTTP 429, not a usage limit) that cuts a reply after its text rendered goes through the standard retry lifecycle with the turn kept: once the wait is over, or on the next model of the chain, a text-only turn continues from a reminder, and a turn with tool calls from their results.

These reminders (`stream-stall-continue.md`; `rate-limit-continue.md`; `malformed-function-call-retry.md` or `schema-enforcement-retry.md`) are hidden `continue-reminder` custom messages, stored right after the turn they continue. The model reads them as developer messages.

Retry state is owned by `TurnRecovery`:

- retry attempt counter (`0` means idle)
- retry lifecycle promise and resolver
- retry backoff abort controller

Flow (`#handleRetryableError`):

1. Read the `retry` settings group and stop when retry is disabled (except the intrinsic one-shot Fireworks Fast-to-base fallback).
2. Increment the retry attempt and create the shared retry lifecycle promise on the first attempt.
3. Calculate whether the current model's retry budget is exhausted.
4. Classify the error, parse retry timing, and compute capped jittered backoff: `min(retry.baseDelayMs * 2^(attempt-1), 8000ms) * (75–100% jitter)`. Stale OpenAI Responses replay errors reset the provider session and use delay `0`.
5. For usage limits, apply a successful credential switch or banked Claude/Codex reset immediately when the corresponding reset policy permits it; otherwise wait for the earlier of the provider hint and the next temporarily blocked sibling credential.
6. A `reasoning_extraction` classifier refusal of a request that replayed other models' reasoning as text (`demotedReasoningBlocks > 0`), with retry budget left and reasoning not already omitted for that model, is retried once on the same model with delay `0` and that reasoning omitted (`omitDemotedReasoning`), before any unchanged resend or fallback chain. The category itself proves the classifier, even for a model the catalog does not recognize. The session keeps omitting the reasoning for its main and side requests on models the catalog marks as running that classifier or that have made such a refusal. A resumed session restores this decision from refusals recorded on its branch. A refusal that outlives the strip can use the shared unchanged-resend allowance before the next step.
7. A connection that died without an HTTP status (`AIError.Flag.Connection`: a closed socket, a cut chunked body, an event stream without its end) keeps the chain waiting for two retries when no lower layer has repeated the request: the model had begun to stream, or no provider loop repeats that text. Each of the two waits a random part of the whole backoff window, `0–100%` of `min(retry.baseDelayMs * 2^(attempt-1), 8000ms)`, so sessions that a restarted gateway cut together do not come back together. A capacity limit, a refusal, an account-policy denial and a timeout are not held.
8. When allowed, consult configured model fallback chains. `retry.fallbackOn` decides whether this error class may (`any`, `usage-limit`, `except-usage-limit`). A walk leaves the failed model for the rest of the turn's retries, with delay `0`, and the next run's choice serves the turn; when the other candidates cool too and no same-model retry is left, that run waits for the soonest of them. Once the same-model refusal allowance and demoted-reasoning repair are spent, classifier refusals otherwise only continue when a credential or model switch succeeds. Account-policy denials require such a switch regardless of refusal metadata. Thinking-loop redirects stay on the same model; a temporarily blocked sibling credential within the wait cap is preferred over model fallback. An OpenAI `cyber_policy` refusal judges the content: no other login gets the request, the walk passes over the chain's other OpenAI models and those whose family the catalog cannot tell, and the refused model takes no cooldown. The fallback then serves the rest of the prompt; the next prompt goes to the requested model again. A turn with no other family in its chain ends with the refusal.
9. If the current model's retry budget is exhausted, stop unless a model switch or confirmed credential reset permits continuation. A fallback model receives a fresh retry budget; credential recovery keeps the cumulative count. Known thinking-only stream-close routes have a one-retry cap rather than the full configured budget, and an `apiKey` command that keeps producing no key has a cap of three retries in a row.
10. If the final delay exceeds `retry.maxDelayMs` and no credential/model switch happened, emit final failure without sleeping, except an authoritative usage-reset wait explicitly allowed by `retry.waitForUsageReset`.
11. Record the recoverable error, emit `auto_retry_start`, and remove the failed assistant from active context unless preserving a resolved interrupted tool turn or proven-unexecuted tool-call/result pairs.
12. Sleep with abort support, then schedule `agent.continue()` through the post-prompt task scheduler for the same prompt generation.

### What resets retry counters

`#retryAttempt` resets to `0` in these cases:

- first successful non-error, non-aborted assistant message after retries started (emits `auto_retry_end { success: true }`)
- retry cancellation during backoff sleep
- max retries exceeded path
- max delay exceeded path
- classifier refusal or hard error with no fallback model applied
- a later error settles without retry or compaction continuation
- omp itself cuts the retried reply off, for example after a failed edit preview (emits `"Retry cancelled"`); a stream-rule interrupt keeps the chain open and goes on with it
- the scheduled retry's run ends without a reply: a gate such as the cost cap stopped it before its request, or the run's deadline (`--max-time`) passed during the backoff (emits `auto_retry_end { success: false }`, or `"Retry cancelled"` after `abortRetry()`). A reply that ended since the attempt began owns the chain's end instead, even when it settles after its run.

The retry promise resolves and clears whenever the chain ends.

## Backoff and max-attempt semantics

Settings:

- `retry.enabled` (default `true`)
- `retry.maxRetries` (default `10`)
- `retry.baseDelayMs` (default `500`)
- `retry.maxDelayMs` (default `300000`, 5 minutes; `<= 0` disables the fail-fast cap)
- `retry.waitForUsageReset` (default `false`; allows provider-timed usage resets to exceed the delay cap)
- `retry.giveUpAfterMinutes` (default `0`, off; see [While no provider answers](#while-no-provider-answers))

Attempt numbering:

- attempt counter is incremented before max-check
- start events use current attempt (1-based)
- max-exceeded end event reports `attempt: this.#retryAttempt - 1` (last attempted retry count)

Backoff sequence with default settings, before jitter:

- attempt 1: 500 ms
- attempt 2: 1000 ms
- attempt 3: 2000 ms
- attempt 4: 4000 ms
- attempt 5+: 8000 ms

The actual local sleep is 75–100% of the nominal value, matching Anthropic-style retry jitter so concurrent sessions do not retry in lockstep.

Delay override inputs can come from parsed retry headers (`retry-after-ms`, `retry-after`, `x-ratelimit-reset-ms`, `x-ratelimit-reset`) or usage-limit backoff. Without provider timing, recognized concurrency/rate-limit reasons can impose their own wait windows. Credential/model fallback switches set delay to `0`; otherwise parsed hints can extend the capped local delay.

If the delay exceeds `retry.maxDelayMs` and no switch succeeds, retry normally fails immediately. `retry.waitForUsageReset: true` permits a longer usage-limit wait only when timing is authoritative (parsed provider reset timing or a complete usage-report future reset), not a guessed exhaustion backoff. Long waits remain abortable and are chunked to avoid timer overflow; they also hold unattended/subagent runs.

Usage-limit waits run to a wall-clock deadline, so time the machine spends asleep counts toward the reset; ordinary backoff stays monotonic. They end early when an account signed in during the wait, in this or another omp process, can serve the request.

An empty Anthropic prepaid balance (`Your credit balance is too low`) goes to another account or a fallback at once. Without either, the same request is repeated after 30 to 37.5 seconds, or after a longer wait the provider names, within `retry.maxRetries`: with the default of 10 retries at least five minutes, in which a top-up or an automatic reload lets the turn go on. Other spent balances and spend caps end the turn, since waiting does not lift them.

A provider repeats a refused request itself before its error reaches this policy: up to 10 times on Anthropic Messages and 5 on the OpenAI APIs, each after the wait it was told. A rate limit (HTTP 429) is not repeated there while another route could take the turn: every request asks the router first, and with an answer the 429 comes back after one request and the turn goes to that route. The repeats stay on when no route can take it, `retry.fallbackOn` is `usage-limit`, the context is past `retry.rateLimitFallbackMaxContextTokens`, or the turn would be retried on its model anyway because of signed thinking. Auto-compaction, advisors, titles and `omp auth-gateway stdio` do the same with their own next model.

### While no provider answers

A turn's retries hold the provider's own, so with the default settings and an Anthropic model it sends up to 121 requests before it ends. That takes about ten minutes where the connection is refused, half an hour where packets vanish, since a request gives up a connection after ten seconds, and ten hours with a provider that takes each request and stays silent for the five minutes of the first-event timeout (`providers.streamFirstEventTimeoutSeconds`, `PI_STREAM_FIRST_EVENT_TIMEOUT_MS`). A turn that outlasts the outage goes on by itself.

`retry.giveUpAfterMinutes` ends such a turn after that many minutes without an answer, also with `retry.enabled: false` (`ProviderSilence`, `packages/coding-agent/src/session/compaction/provider-silence.ts`). The count runs over the turn's requests and the waits between them, and starts again when an answer begins. Error replies are no answer. A wait that the provider asked for, a usage reset, a wait for a request slot or for a cooling model, and `/pause` do not count. Past the limit:

- a request in flight is ended, unless its response headers have come: that one is left to its own first-event timeout, and its answer, if one comes, is taken
- no retry, credential switch or fallback follows, and an open retry chain ends with `auto_retry_end { success: false }`
- the turn ends with `No model provider answered for 15m, so the turn ended (retry.giveUpAfterMinutes). Last error: …`, and the session takes the next prompt with the whole conversation

An automatic compaction inside a turn has [a limit of its own](./compaction.md#while-no-provider-answers), and its time does not count here.

## Abort mechanics

### Explicit retry abort

`abortRetry()`:

- aborts `#retryAbortController` (if present)
- resolves retry promise (`#resolveRetry()`) so awaiters are unblocked

If abort hits while sleeping, catch path emits:

- `auto_retry_end { success: false, finalError: "Retry cancelled" }`
- resets attempt/controller

### Global operation abort interaction

`abort()` calls `abortRetry()` before aborting the active agent stream. This guarantees retry backoff is cancelled when user issues a general abort.

### TUI interaction

On `auto_retry_start`, EventController (`#handleAutoRetryStart`):

- stops the working loader and clears the status container
- renders a `retryLoader` with text: `Retrying (attempt/maxAttempts) in Ns… (esc to cancel)`

`Esc` cancellation dispatches on live session state rather than a swapped handler: the input controller checks `viewSession.isRetrying` and calls `viewSession.abortRetry()` (alongside its compaction/handoff abort checks).

On `auto_retry_end` (`#handleAutoRetryEnd`), it stops and clears the `retryLoader` and status container.

## Streaming and prompt completion behavior

`prompt()` ultimately waits on `#waitForPostPromptRecovery()` after `agent.prompt(...)` returns; that loop awaits the retry lifecycle promise alongside TTSR resume and deferred post-prompt tasks.

The retry lifecycle promise belongs to the logical prompt execution, but its resolution is not a persistence or event-delivery barrier. Core event subscribers run asynchronously: successful retry recovery can still be rewriting persisted error annotations before it emits `auto_retry_end`, even after the retry promise resolves.

Headless callers that detach listeners or dispose the session after a prompt should wait for session settlement first:

```ts
await session.prompt(input);
await session.waitForIdle();
unsubscribe();
await session.dispose();
```

`AgentSession.waitForIdle()` drains core streaming, pending advisor card events, internal session event handlers, and deferred recovery. A manual compaction that cut the turn and resumes it counts as part of that turn, so the barrier also waits for it to end. It rechecks for streaming and event handlers started during settlement. This keeps a successful retry's `auto_retry_end` observable before the caller unsubscribes, without changing retry policy or the ordering of `agent_end` relative to `auto_retry_end`.

This barrier does not await arbitrary asynchronous work started by public subscribers. Call it outside callbacks whose completion the session itself awaits; otherwise the drain can wait on its own caller. The barrier has no timeout of its own, so hosts still need an external deadline for stalled work.

## Controls: settings and RPC

### Configuration knobs

Defined in `packages/coding-agent/src/session/settings.ts`:

- `retry.enabled`
- `retry.maxRetries`
- `retry.baseDelayMs`
- `retry.maxDelayMs`
- `retry.waitForUsageReset` (default `false`)
- `retry.giveUpAfterMinutes` (default `0`, off)
- `retry.modelFallback` (default `true`; gates configured retry model-fallback switching)
- `retry.fallbackOn` (default `"any"`; `"usage-limit"` or `"except-usage-limit"` restrict which errors walk the chains)
- `retry.rateLimitWalksChain` (default `false`; `true` walks the chain as soon as a rate limit fails the turn, including after signed thinking, instead of keeping the failing model for its whole retry budget)
- `retry.rateLimitFallbackMaxContextTokens` (default `100000`; a session with a larger context does not go to another model for its own rate limit)
- `retry.fallbackChains`
- `retry.fallbackRevertPolicy` (`"cooldown-expiry"` by default; `"never"` disables the [return](#return-to-the-requested-model))
- `retry.fallbackNotice` (default `false`; `true` [tells the model](#telling-the-model) that it serves in another one's place, and why)
- `retry.fallbackReturn` (default `"cooldown"`; `"compaction"` keeps a session that a rate limit or an overload (HTTP 429, 529 or 503, or an error text read as one) moved to a fallback on that fallback until a compaction the requested model can read, a `/clear`, or a person's model choice, instead of the [return](#return-to-the-requested-model) at the end of the cooldown. The requested model, and any model of the chain before the fallback, then serves only when no later model can, among the models the usage check admits. The router's own move and return records end nothing; an OpenAI native compaction the requested model cannot replay ends nothing; and an automatic switch (a prewalk or a context promotion) is no choice, whichever model it names, unless it is the newest switch before the newest reply and switched to the model that reply came from. A held fallback that ends a turn with an error nothing retries (a 400, 401 or 404 with no later model of the chain to walk to, or a context overflow no compaction cleared) ends the hold: the session writes a `fallback-hold-ended` entry and is routed as under `"cooldown"`, after a resume too, until a fallback serves it again; a 429, 529, 503 or 500, a lost connection, a refusal and an abort keep the hold, and with the setting off nothing is written. Another session's cooldown of the requested model holds the same way. The failed reply's error text decides whether a failure holds, since the cooldown record keeps only the kind of failure: a 429 holds even when it is recorded as a usage limit, and an Anthropic `rate_limit_error` holds unless it names a spend limit, credits or a plan, but a refusal, a credential or extension failure, a spent quota or plan, or another error (401, 404) holds nothing. Every retry of a failed call is as under `"cooldown"`: the walk after the failure, its wait, and the route of each retried run and of each continuation of the failed call. A held session's compaction is written by its fallback: its summary and handoff go there first, also before a resumed session's first run, and its automatic compaction makes no native compaction on the requested model. While that fallback cools, compaction goes where it goes without the hold. A fallback that differs from the requested model only by an OpenRouter `@upstream` pin is not held, since a reply records no pin. It holds nothing while `compaction.enabled` is off, or with `retry.usageAwareFallback` under `retry.usageReservePolicy: fail-closed`)
- `retry.fallbackReturnMaxTokens` (default `0`, which turns this off; with `retry.fallbackReturn: compaction`, a session returns before the compaction while the requested model's prompt cache still holds the prompt it last answered (the lifetime of the tier that reply wrote or its requests ask for, less a tenth and at most 5 minutes), no history it read was rewritten since (a shake, a tool-result prune or an image drop), and what it would be sent since then is at most this many tokens as the requested model counts them: the messages, extension messages and branch summaries, and the run's new input or a handoff's own instructions)
- `retry.usageAwareFallback` (default `false`; runs a preflight for supported coding-plan usage reports)
- `retry.usageReservePct` (default `10`; remaining-quota reserve threshold)
- `retry.usageReservePolicy` (default `"confirm"`; `"auto"` and `"fail-closed"` are also supported)

Programmatic toggles in session:

- `setAutoRetryEnabled(enabled, persist = false)` applies a session-scoped `retry.enabled` override; pass `true` as the second argument to write the global setting
- `autoRetryEnabled` reads `retry.enabled`
- `isRetrying` reports whether retry lifecycle promise is active

### RPC controls

RPC command surface:

- `set_auto_retry` → `session.setAutoRetryEnabled(command.enabled)`
- `abort_retry` → `session.abortRetry()`

Client helpers:

- `RpcClient.setAutoRetry(enabled)`
- `RpcClient.abortRetry()`

## Event emission and failure surfacing

Session-level retry events:

- `auto_retry_start { attempt, maxAttempts, delayMs, errorMessage, errorId? }`
- `auto_retry_end { success, attempt, finalError?, retryErrors? }`
- `retry_fallback_applied { from, to, role, reason? }`
- `retry_fallback_succeeded { model, role }`

`from`, `to`, and `role` retain their existing selector semantics.
The optional `reason` explains the decision using the triggering health snapshot
or provider error. The TUI displays a sanitized, bounded preview below the
source-to-target warning, and collab guests get the same warning text from
their host; extensions and RPC receive the complete reason.
Usage preflight notices distinguish plan-ineligible accounts, exhausted or
blocked accounts, and the configured reserve threshold. They include the time
until the earliest reported future reset when available,
and state that no request was sent to the source model for that attempt.
Startup quota skips use the same explanation in `modelFallbackMessage`.
Request-failure notices include the provider's error instead of implying a
preflight skip. A turn the agent loop ended itself (for example, after the
model kept missing a soft tool requirement) reads `Turn stopped: …` instead of
`Request failed: …`, since no request failed. Each switch also records its
cause on the fallback's `model_change` entry (see `docs/session.md`).

On success, `auto_retry_end` also carries additive `retryErrors`: one `RetryErrorUpdate` (`entryId`, `persistenceKey?`, `note`, `retryRecovery`) per persisted error entry left behind by the retry chain, recording how recovery happened (`recovery`: `plain`/`wait`/`credential`/`model`, plus a human-readable `note` such as `rate-limited; switched account; retried`) and which successful message superseded each error (`supersededBy` with timestamp/provider/model/responseId). Extensions and RPC consumers receive the same fields.

Propagation:

- emitted through `AgentSession.subscribe(...)`
- forwarded to extension runner as extension events
- in RPC mode, forwarded directly as JSON event objects (`session.subscribe(event => output(event))`)
- in TUI, consumed by `EventController` for loader/error UI

Final failure surfacing:

- On max-exceeded, max-delay failure, a retry whose run ended without a reply, or cancellation, `auto_retry_end.success === false`
- TUI shows: `Retry failed after N attempts: <finalError>`
- Extensions/hooks receive `auto_retry_end` with same fields
- RPC consumers receive same event object on stdout stream

### ACP notifications

ACP delivers retry progress through JSON-RPC extension notifications.

| Method             | Params                                                           |
| ------------------ | ---------------------------------------------------------------- |
| `_omp/retry/start` | `sessionId`, `attempt`, `maxAttempts`, `delayMs`, `errorMessage` |
| `_omp/retry/end`   | `sessionId`, `attempt`, `success`, optional `finalError`         |

`sessionId` is the ACP session handle. A start reports the scheduled retry attempt and its wait in milliseconds. An end reports the result of the retry sequence. `success: false` covers failure and cancellation. For a cancelled prompt, the `session/prompt` response carries `stopReason: "cancelled"`.

Error messages omit local HTTP request diagnostics. The agent buffers these live notifications until the client knows the session. Session replay reads the stored transcript.

## Failed turns across rebuilds

The live context keeps a failed or aborted turn until something drops it, and each request meanwhile sends that turn, its tool calls with their results, and its effort and tool changes. A context rebuilt from the session file (reopen, `/resume`, compaction) sends the same:

- **A turn nothing dropped** does not stand in the rebuilt context, which must neither end on it nor continue from it. The message before it carries the turn and its paired tool results (`left-out-turns.ts`). They go back into the request, before extension `context` hooks run, once a later conversation turn follows. An `excludeFromContext` row, an eval snapshot or a custom message that started no turn does not count as one, and a later assistant turn means a retry replaced the carried one.
- **A turn that was continued** stays in place: one an automatic retry preserved with its tool results (marked `continued: true`, live too, so a later attempt of the chain leaves it alone), and one a `continue-reminder` follows. A reminder whose turn a compaction cut off is left out.
- **A turn that was dropped** stays out with its tool results. A `retry-replaced-turn` entry names it: `{ entryId }` when Retry or a bare resume replaced it, `{ entryId, dropped: true }` when an automatic retry, a dead end (a payload no compaction can shrink, a terminal request-body timeout) or a `discard`-mode rule interrupt took it out. The mark stands behind the turn's results and any hook context after them; what follows the mark belongs to no dropped turn. It sits on the branch, so a branch that leaves the tree before it has the turn again.

A mark that cannot be stored is logged as a warning, and the retry goes on.

A running session rebuilds its context too (a superseded tool result pruned, a compaction, a model switch), so a turn that just failed can already ride on the message before it. Recovery looks a turn up with the carried ones in their places (`expandLeftOutTurns`).

A manual Retry decides from the live context with the carried turns in their places. It removes only the turn it selects and that turn's paired results; earlier failures and the rows between them stay. When a later failure was dropped from the context (a request too large), Retry selects that one and leaves the failed turn the context ends in. So it selects the same turn before and after a reopen, except after a refusal: a refused request leaves only a `provider_refusal` entry and no turn, so a reopened session's Retry selects the failed turn the context ends in, or finds nothing to retry. When the context holds no failed turn at its end, Retry looks for one in the stored transcript: a turn that was only dropped can still be selected, one that Retry or a recovered automatic retry replaced cannot. A context that ends in a `continue-reminder` keeps both the reminder and its turn.

Custom messages are stored with `startedTurn: true` when a run takes them as input. That is how a rebuild tells a turn-starting message from a note. In a session written before the field existed, no custom message ends a failed turn by itself.

Restored failed replies are matched to their entries by entry id, since the context can hold other text than the file (unmasked secrets).

## Permanent stop conditions

Retry stops and will not auto-continue when any of these occur:

- `retry.enabled` is false (except intrinsic Fireworks Fast-to-base degradation and independent terminal-stop handling)
- error is not retry-classified and no eligible hard-error model switch succeeds
- error is context overflow (delegated to compaction path)
- max retries are exceeded and no fallback model is available
- provider-requested delay exceeds `retry.maxDelayMs`, no credential/model switch is available, and the authoritative usage-reset opt-in does not apply
- no model provider has answered for `retry.giveUpAfterMinutes`, when that is set
- user cancels retry (`abort_retry` or `Esc` during retry loader)
- global abort (`abort`) cancels retry first

A new retry chain can still start later on a future retryable error after counters reset.

## Operational caveats

- Classification uses normalized `AIError` flags/status plus provider-aware text fallback; it is not limited to structured errors or to regex matching alone.
- Retry strips the failing assistant error from **runtime context** before re-continue, but session history still keeps that error entry. When the retry chain eventually succeeds, each persisted error entry from the chain is marked with a `retryRecovery` marker (`status: "recovered"`, plus kind/attempt/note and the superseding message; entries whose error was rendered moot carry `status: "superseded"` instead). The terminal transcript and session tree show a dim note with a preview of the error. For model fallback, it names the successful request's provider/model route, not the upstream model chosen by that provider. This display works both live (via the success event's `retryErrors`) and after reopening the session. The error entries remain excluded from rebuilt LLM context, except a turn the retry preserved and continued from (`continued: true`).
- `RpcSessionState` currently exposes `autoCompactionEnabled` but not an `autoRetryEnabled` field; RPC callers must track their own toggle state or query settings through other APIs.
- A move to a fallback appends a temporary `model_change` entry, and the return appends another marked `fallbackReturn`. Resume and session switches read neither: they restore the requested model and the person's thinking level.
- A same-provider Anthropic fallback candidate is skipped while the latest assistant turn carries signed or redacted thinking from a different model and another attempt on the signing model follows; a classifier refusal, account-policy denial, non-retryable error, wait past `retry.maxDelayMs`, spent retry budget, or (only when `retry.rateLimitWalksChain` is `true`) a rate limit on the signing model moves to that candidate, and Anthropic drops the earlier thinking blocks the new model cannot read. The exception is a usage-limit wait past `retry.maxDelayMs` that the authoritative usage-reset opt-in (`retry.waitForUsageReset`) waits out: the signing model is retried after the reset, so the candidate stays skipped. While a classifier refusal's fallback credit can still be redeemed, only the credit's target models pass.
- Usage-aware preflight runs before a provider request when `retry.usageAwareFallback` is enabled. For a prompt and for a custom message that starts a turn, it runs after the `before_agent_start` handlers, so it judges the model a handler switched to. Under `"fail-closed"`, its refusal of a caller's turn (a prompt, a message sent to start a turn, a visible message a user authored, an idle aside included, a resume) is the stop `no_route` (not retryable, `route` the requested model, `reason` the `Usage preflight blocked:` text), and the turn ends as a run whose route hook finds no route ends: the run starts, records the prompt or message and the context it took for its turn in the session and its file, and ends before any request with that stop on `agent_end` and a `model-router` error notice. A `sendCustomMessage` that asked for the turn rejects with that stop, while `prompt()` resolves. An extension's `pi.sendMessage` resolves: it says whether the session holds the message, which the refused run recorded, and `agent_end` carries the stop. The refused run takes the input queued for it to record it: no usage check holds that input back, and no auto-prewalk or auto-parallel judge reads it. Once the check refused, the prompt's setup sends no pre-prompt compaction, auto-thinking classification or image description; a typed prompt's auto-prewalk and auto-parallel judges start before the check. An automatic continuation the check refuses (a retry, a queued-message drain, a stop hook's continuation, an idle aside that asks for no turn, unless a user authored it and it is visible) starts no run; a wake that starts its run is refused at its first model call. It prefers healthy same-provider coding-plan accounts before configured model fallback; ordinary configured API keys are excluded. Unknown/unmapped usage fails open. `retry.modelFallback` gates model switching, not the preflight's account selection or `"fail-closed"` policy. At the reserve threshold, `"confirm"` asks interactive sessions and keeps the current model when declined; sessions without a confirmation UI automatically apply an eligible fallback. `"auto"` applies an eligible fallback without asking. `"fail-closed"` rejects reserve or depleted usage instead of spending it or selecting a fallback. Depleted usage under the other policies applies an eligible fallback without a reserve confirmation. Under `cooldown-expiry`, a usage fallback returns to the model it left at the next restore point once that model's usage reads healthy, even before its reported reset; `/switch` and `/model` without arguments, and the `/switch` picker, name the model it stands in for. An explicit model pick ends the episode.
- A prompt whose active model has no usable credential walks `retry.fallbackChains` (gated by `retry.modelFallback`) before failing with `No API key found`. Under `cooldown-expiry` the session returns to the primary once its credential does. When no model of the chain has a key either and the active model's key comes from a `!command`, the prompt does not fail there: its request fails retryably, and auto-retry runs the command again.
