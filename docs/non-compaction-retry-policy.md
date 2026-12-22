# Non-compaction auto-retry policy

This document describes the standard API-error retry path coordinated by `AgentSession` and implemented by `TurnRecovery`.

It explicitly excludes context-overflow recovery via auto-compaction. Overflow is handled by compaction logic and is documented separately in [`compaction.md`](./compaction.md).

## Implementation files

- [`../packages/coding-agent/src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts)
- [`../packages/coding-agent/src/session/turn-recovery.ts`](../packages/coding-agent/src/session/turn-recovery.ts) — retry classification, backoff, credential rotation, and model fallback
- [`../packages/coding-agent/src/session/model-router.ts`](../packages/coding-agent/src/session/model-router.ts) — the route that serves a run, and the cooldown a failed route takes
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

## The route that serves a run

A session holds two models. The requested model is the one a person, an extension, prewalk, a plan handoff, startup or a resume chose; only those write it, and unflagged `model_change` entries record it. The serving route (`session.model`) is the model a run's requests go to; only the router writes it, and the transcript records each of its moves onto a fallback and back (below). Each reply records the model that answered it.

Startup and resume request a model with or without a key: the first model of a list (`--model A,B`, a subagent's model patterns, also when no credential is configured for that model at all), the default role's model when its chain names a model that has a key, and the model a resumed session saved. A list's later models and the role's chain are its candidates, and its first run serves on one of them while it has no key. For the default role's model, its candidates are the entries of its chain within the `enabledModels` scope, keyed or not: they replace that chain for the session, so its runs never go to an entry outside the scope startup applied, and the transcript keeps them as a list's (`model-candidates`), so a resume restores the model without a key. A resume resolves a saved list's first model again after extension providers register and discovery runs, so a model that only they bring is still the requested one. Only a model the catalog lacks is not requested: a default role whose model the catalog lacks starts on the first entry of its chain that has a key.

A run is the agent's work from a prompt or a continuation until it stops. Before a run sends anything, its route hook (`Agent.setRouteHook`) asks the router once which route serves it, and the route stays the same for the whole run: a switch inside a run would change the provider state, the prompt cache key, the tools and the system prompt under it. The run's tools are built and run for that route, not for the requested model it stands in for: the edit tool's variant (`edit.mode`, `edit.modelVariants`) and the file display of `read`, `grep` and `write` (hashline anchors or plain lines) are the serving route's. The session's runs, each advisor's runs and each subagent's runs ask this way; side requests (compaction summaries, handoff, branch summaries, `/btw` and other ephemeral turns) ask the same router before they build their request, and build it for the route it answers: its tool dialect (under an owned dialect the history goes out in the dialect, as a run sends it, never as native tool calls), its tool-description pruning (a side request prunes only where the prompt carries the descriptions and that route's own policy prunes), its images (kept for a vision route, replaced with a placeholder and described for a text-only one), history and provider-context transform. A handoff, a branch summary and an ephemeral turn start from the requested model, as the next run does, not from the route that served the last run: once the requested model's cooldown ends, they go to it again. A model requested while that choice reads a key is chosen for again, as a run's hook does; one requested after the choice and before an ephemeral turn sends rejects the turn (retryable), as a change of the serving model does. When no route can serve and none cools, a side request goes to a model only when the router passed it over for its key alone (its own key resolution then fails); a model the turn's own tests pass over (spent usage, a reserve `retry.usageReservePolicy: fail-closed` keeps, a route the turn holds back) sends nothing. A compaction summary asks once over every configured summary model and each one's chain, so it waits only while all of them cool, and a stop names the soonest deadline among them; an automatic summary whose route returns a retry time gives it up for a wait over 30 s only while another route can take the request now (not cooling, admitted, with a key), else waits within `retry.maxDelayMs`. A subagent's completion probe judges the serving route's prompt cache, so it goes out only on that route: when the router would send it to another route, it sends nothing. pi-ai's model-call guard refuses a request to a cooling route from any caller, the direct `completeSimple` callers included; a walk-only cooldown (below) refuses none, since only the router's choices read it.

A run that serves a route other than the requested model does not keep it after the requested model can serve again. Before the request that opens each later turn of the run, the run's gate asks the router what the next run would get for the requested model (the request the route hook asks: not cooling, a walk-only record included, not held back by the turn's walk, within the effort cap, its usage admitted, with a key); the check sends no request and records nothing. When the answer is the requested model, the run ends there, as at any turn boundary: the turn's input (tool results, a steer, a follow-up, an aside) is recorded once, no turn is left open, and the task goes on in a new run that the session starts itself, with no new prompt. That run's route hook installs the requested model with its own provider state, prompt cache key, system prompt and tools, and the history rebuilt for it and compacted to fit it; when no compaction makes it fit, the run ends with `context_overflow` and sends nothing. The route still stays the same within each run. The run's first request (its route was just chosen), a re-sample or retry inside an open turn (a Harmony re-sample), and a continuation of the same turn (a re-sample of a paused `pause_turn` reply, also after the tool calls such a reply carried, the continuation after a reply cut at its output limit, a soft tool requirement's forced turn, the nudge after a tool call leaked as text) are no such boundary, also when a steer or an aside queued meanwhile joins the request. Only a fallback of the requested model the run chose its route for is undone this way: a model chosen during the run (a person's, an extension's, prewalk's) is still the next run's requested model. A session that is aborted, reaches its cost cap, moves to another session or branch, or is given another requested model while the router answers starts no new run for it. The return records no failure or cooldown and uses no retry budget; its one transcript entry is an unflagged `model_change` under the fallback role naming the requested model, written when the move it undoes was recorded. It announces no `retry_fallback_applied`, and the next served turn notes that the primary model is available again. A subagent is a session and returns as one. An advisor returns at its next batch: each batch starts with a route choice and keeps its route to its end, so a batch that serves on a fallback stays on it after the requested model's cooldown ends, and the next batch starts on the requested model.

A returned request that fails is a new failure of the requested model, and the existing walk takes it: its cooldown is recorded and the turn goes on on the next candidate. Only the failed reply leaves the history, so the work the fallback did (its tool calls and their results) is neither lost nor run again. The return's check reads the requested model's key, and its usage under `retry.usageAwareFallback`, as the next run's route choice would, under the run's abort signal, so an abort ends the check at once; a healthy usage read can release the session's sticky account, as any route choice's read does.

The router takes the requested model's candidates in order: the requested model; for a Fireworks Fast model its Standard model (Fast and Standard are one candidate pair); the models of its `retry.fallbackChains` chain that resolve and have configured auth, each with the effort its spelling names; then each of those models' own chains. Routes compare as strings, `@upstream` included, and a route appears once. It answers the first candidate that the turn does not pass over (a model that made a classifier refusal in the turn, a provider a long usage limit left), whose effort fits the session's cap, that is not cooling, that `retry.usageAwareFallback` admits, and that has a key. The cap holds for the requested model too: one with an effort at or under the cap runs at its effort clamped to the cap, and one whose lowest effort is above the cap is passed over like any other candidate.

The router's answers:

- a candidate: the run goes to it. A route other than the agent's current one is installed for the run with its effort, tokenizer, context window and the model's other run settings; when that route reads another compaction than the previous one, the context is rebuilt for it and, when it does not fit, compacted before the run's first request. A route other than the requested model is a fallback of it, whichever path installed it: one this choice installs, and one the run keeps because a choice between runs, a resume or startup already serves on it, are both announced as `retry_fallback_applied`, and the turns they serve are attributed as a fallback (`servingModel.isFallback`, a task's receipt).
- wait: every candidate is cooling and the soonest cooldown ends within `retry.maxDelayMs` (`0`: no bound). The run waits under its abort signal and asks again.
- blocked: the soonest cooldown ends past `retry.maxDelayMs`. The run ends before any request with the retryable stop `model_cooldown`, which gives the route whose cooldown ends soonest and the time it ends (`retryAtMs`). The input stays in the session for the next turn, with every steer and follow-up queued while the run chose its route: they leave the queue for the transcript, so none waits for a run the same stop would end, and each prompt that queued one ends with that stop. A run that resumes a reply whose tool calls have no results yet runs those calls first, as it does before its first request when a route serves it, so the queued input follows their results and no input stands between a call and its result. A route whose context does not fit even after compaction ends the run with the stop `context_overflow`.
- none: no candidate can serve and none is cooling. A candidate passed over for its key alone serves, the requested model first when it is one, and its own key resolution fails the request. A candidate above the session's effort cap (`thinkingLevelCeiling`, a task's effort) or held back by the turn's own tests never serves this way: when every candidate is one of those, the run ends before any request with the stop `no_route`, which is not retryable and names the requested model, and the input stays in the session for the next turn. Side requests (a compaction summary, a handoff, a branch summary) take the same rule, and fail without a request where it leaves no candidate.

A model list `[A, B]` given to a session (its `modelPattern`, as `--model A,B` gives it, or a task's model list) makes A the requested model and B its candidate, ahead of A's own chain; a task spawn adds its parent's model after them, except for a subagent held to its named models, which walks its own list alone. These candidates belong to the session that was given the list, never to a `Settings` object other sessions may share, and its transcript keeps them (`model-candidates`) with the cooldowns its router recorded (`model-cooldown`): a resume, a session switch into the transcript (`switch_session`, the resume picker) and a parked subagent's revive restore both, from the branch they restore (a sibling branch's list is not read), and A restores without a key while its candidates serve. A saved first model matches the model restored or named with its effort suffix, `:max` and `:auto` included, set apart from its id. A task or vibe child that inherits its parent's model (nothing names one for it) gets the parent's requested model, with its `@upstream` pin, followed by the candidates the parent's list gave that model, as its own list: a parent on `[A, B]` serving on B while A cools, has no key or has spent its usage starts a child that serves on B too.

One site records a failure: the turn's error handler. It applies the same-model retry rules below first, and records nothing while they retry the model; when they give up on the model and the failure walks the chain, it records the model's cooldown (the time the provider stated, else the backoff its error text reads as, else 5 minutes), drops the failed reply and its synthetic tool results, and the turn goes on in a new run, whose choice passes over the cooling route. A walk that finds no other route records the cooldown too, and the turn ends on the error. A usage limit (a billing cap included) of a model with no other candidate records a walk-only cooldown: the credential store holds that account until its reset, a saved reset (`claudeResets`, `codexResets`, `omp usage reset`) or a top-up, and the session's next request on the model is its recovery from them, so the record holds no request of a session that asks for that model and serves on it: its next prompt and its resume go to the model, and the model-call guard refuses none by it. Every other choice reads the record as a cooldown until it ends: a walk passes the model over as a fallback of another model, and a session or an advisor that serves on a fallback of the model does not go back to it. A classifier refusal cools the model that refused for a fixed 5 minutes, whatever its text says, once its same-model retries are spent and its walk starts. Of two cooldowns on one route, a running one that holds every request stands over a walk-only one, and of two of one kind the later deadline stands, in the session and in the thread that owns the registry, so no record shortens a cooldown of its kind. An OpenAI `cyber_policy` refusal is not sent again: it cools every OpenAI route, and every route whose family the catalog cannot tell, for `retry.cyberPolicyCooldownMs` (1 h) across the session tree. Each refusal cools them from its own time, so a refusal that comes during the cooldown (a request already in flight, another session of the tree) moves its end to one cooldown after that refusal. A cooldown ends only at its deadline; no prompt, message, compaction or model choice ends one. The session's transcript records each cooldown, with its kind, the later end of the `cyber_policy` cooldown included, so a session resumed in a new process sends nothing to a route whose cooldown still runs, and still sends its own model its prompt under a walk-only one. The first turn after the requested model's cooldown ends goes to the requested model again, in the same task: a run on a fallback ends before that turn's request and the task goes on in a new run on the requested model (above), with no new prompt. This holds inside the turn whose walk left it too, once the walk no longer holds the requested model back (the walk's hold ends with the first reply on the fallback that has output): the run that walk chose takes the turn, and the walk after its next failure goes back to the requested model once its cooldown has ended, or waits for that cooldown within `retry.maxDelayMs` as for any cooling candidate. A fallback the walk leaves is not taken again in that turn, even once its cooldown ends, so a turn whose fallbacks keep failing ends.

A subagent in a worker thread reads the registry's mirror there. The mirror sends each cooldown it records, with its kind, to the owner, also when it already holds a later deadline for that route itself, and keeps the owner's answer, the cooldown that stands there, so a longer deadline the owner already holds for that route (another thread's) holds in the worker at once, before the owner's update reaches it. The mirror keeps, of its own cooldown and the owner's for each route, the one that stands, so a cooldown it recorded holds in that thread from the record on, even when an update the owner sent before it received the record arrives first. A session that records a failure on a route that already cools longer (another session's record, in its thread or another) writes that longer deadline to its transcript, so the session resumed alone in a new process still passes over the route until then.

An extension records a failure it classified itself with `ctx.models.recordFailure(model, { reason, untilMs? })` and reads a cooldown with `ctx.models.cooldownUntil(model)`; it makes no switch ([extensions](./extensions.md#model-selection-ctxmodels)).

## Failed turns across rebuilds

A rebuilt active context does not end on a failed or aborted turn. It carries omitted failures and their paired tool results on the preceding message, and restores them before extension context hooks when a later conversation turn needs them. Context-only notes, excluded rows and eval snapshots do not themselves continue a failed turn.

Retry removes only the selected failure and its paired results, preserving intervening notes and other failures. Durable `retry-replaced-turn` entries prevent a later rebuild from resurrecting a replaced reply. Custom messages store `startedTurn: true` only when a run actually takes them as input. Recovery identifies restored replies by their persisted entry IDs even when masking changes their text.

## Retry classification

A classifier refusal gets at most two unchanged resends on each model, within `retry.maxRetries`, before the fallback walk. The unchanged mid-stream `reasoning_extraction` resample uses that same per-model allowance, not an additional retry. The repair that removes demoted reasoning changes the request and consumes no unchanged resend; it runs before unchanged resends and keeps its existing trigger, session lifetime and retry-budget checks. Neither refusal repair nor resampling overrides an account-policy denial: without a successful credential or model switch, that denial remains terminal. An advisor sends its two unchanged resends before stripping the primary's reasoning. OpenAI's `cyber_policy` denial is never resent to the model that refused it.


`TurnRecovery.isRetryableError(...)` requires all of the following:

- assistant `stopReason === "error"`
- message is **not** context overflow
- not a terminal admission refusal (`stopReason === "error"` and `errorDispatchRefused === true`, as checked by `TurnRecovery.isTerminalRefusal`), the specially handled full-replay Responses body-read timeout, or an Anthropic HTTP 400 rejecting mutation of latest-assistant thinking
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
- premature upstream WebSocket closure before `response.completed`, including gateway `stream_incomplete` failures delivered inside an HTTP 200 SSE response; terminal HTTP client errors and replay-unsafe output still prevent retry
- Anthropic's empty-prepaid-balance rejection (`AIError.isCreditBalanceTooLow`): an HTTP 400 whose whole body is the error envelope `{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low…"}}`, or the same rejection as an in-stream `error` event after a 200. The check reads the failed turn's `errorMessage`, the provider's own text; the retry hint and request-dump line omp adds for display live only in `errorDisplayMessage` and never reach it, and nothing is removed from the provider's text to make it parse. No other 400 `invalid_request_error` matches, and neither does a plaintext body, a body with any text after the envelope, nor JSON that sits inside other diagnostic text or lacks the envelope's `type: "error"`

Every retry decision reads the failed turn's `errorMessage` and, for timing, `errorRetryAfterMs` (the delay the response's headers asked for). What omp adds to show a failure — the rejected request's dump path under the logs directory, the `retry-after-ms` suffix, provider-specific explanations — is kept in `errorDisplayMessage` and read only to display it, so text in a HOME or logs path cannot change whether or when a turn is retried.

The normalized classifier recognizes the transient categories above from structured flags/status and provider-aware text patterns. Classifier refusals remain a separate typed `stopDetails` decision.

Beyond `isRetryableError(...)`, empty generic aborts may enter the same retry engine when no user, dispose, or streaming-edit-guard abort is in progress. An interrupted turn whose tool calls already have matching results can also be continued safely: the failed assistant/tool-result sequence is preserved so completed side effects are not replayed. Resolved stream stalls and HTTP/2 stream resets (`NGHTTP2_INTERNAL_ERROR`, `NGHTTP2_REFUSED_STREAM`, `HTTP2StreamReset`) use the same preserve-and-continue path. Cursor idle-stall recovery continues after every emitted tool call has a result; the Connect stream is already closed by the idle abort. An HTTP/2 RST is the same: the stream is already dead. A text-only turn (no tool calls) that fails mid-stream after its reply text rendered cannot be replayed without duplicating that text, so it keeps the partial turn and continues with a developer reminder (`stream-stall-continue.md`) to resume where it stopped, up to 3 attempts per prompt while auto-retry is enabled (`TurnRecovery.handleCommittedTextStreamStall`).

Non-retryable hard errors may consult a configured fallback chain when switching models is the recovery; without a successful switch they do not back off and retry the same failing model. `retry.fallbackOn` narrows which errors consult a chain: `usage-limit` keeps every other error on the current model (retryable ones back off and retry until the budget runs out, hard errors surface), and `except-usage-limit` keeps usage limits off the chain. Fireworks Fast-to-base degradation is an intrinsic one-shot safety net and can run even when `retry.enabled` is false.

A terminal admission refusal never retries, consults the hard-error fallback chain, or degrades Fireworks Fast to its base model. This covers memory, cost-cap, usage-preflight, queued-preparation and send-time refusals, including a refused live-steering frame; error text does not determine refusal status. A cost-cap refusal also stops an advisor without fallback or model cooldown. A later explicit request is a new request.

Once the session accepts such a refusal, nothing automatic starts a model call, even while the refused run is still ending. The input the refusal held back stays held until an explicit request carries it. What input may do depends on the authority it got where it entered the session:

- **Explicit:** a person's, host's or RPC client's input with `origin: "outside"` through `prompt()`, `steer()`, `followUp()`, `joinActiveTurn()` or `promptCustomMessage()`; `resume()` and `retry()` are explicit too. The model request that sends the explicit input also carries eligible held input once. A textless `resume()` or `retry()` carries it in the first request its run sends. A steer that the provider takes into a response already streaming (live steering) carries nothing held. The next full model request in the same run carries the released input. If the run ends without that request, the input is held again for the next explicit request. A boundary steer or explicit aside carries held input in its own request.
- **Own:** outside input an extension relays through `sendCustomMessage()` or `sendUserMessage()` with `origin: "outside"`; what a command the user ran sends while its handler runs (a timer or promise the command left behind sends as the extension); a host turn (internal `PromptOptions.hostTurn`: the task executor's assignment and step prompts to its subagent, an `omp compress` round, a `/schedule` prompt whose timer fires); an IRC peer message; a background job's result or notice (a yield kind whose dispatcher sets `outside: true`). It starts work but sends only its own input: it carries nothing held and does not end the hold. If explicit input joins the run it started, the model request that sends that explicit input carries the held input.
- **Automatic:** everything else, whatever its attribution or delivery mode: unflagged input, `origin: "inside"`, synthetic or agent-initiated input, and extension requests. It is held for the next explicit request. MCP notices and late diagnostics (yield kinds without `outside`) stay held through the work own input starts.

Held input has two forms. Queued input stays unrecorded until the provider accepts the carrying request, which places it after that request's explicit input. Prompt or wake input already recorded stays in the displayed transcript but is excluded from provider history for main and side calls. When released, those records keep their original transcript positions and may precede the new explicit input. A released record counts as carried only if the accepted full provider request contains it.

Held input reaches the model, the transcript and the user-message count in the form the same input takes with no hold where it was sent: a synthetic prompt sent between runs stays a developer directive, a template is expanded, notices and attachments are kept. While held it shows in the queue display (`getQueuedMessages()`, `queue_update`) as the same input queued with no hold shows: a skill or custom message shows the chip it would show, and the caller's `onPromptQueued` fires. A slash command in held input runs when it arrives, as it would with no hold: an extension or subagent command makes no model call itself, and anything it sends passes its own hold check; the hold applies only to the text a command leaves to send, such as a custom command's returned prompt. Options that steer the held input's own request do not carry, because held input rides the explicit request: a forced tool choice, a solution space, a skipped compaction check, eager todo or task preludes.

The hold starts when the refusal is accepted: by the agent, in the running turn or in a queued-message dequeue or preparation before any run, or by the session, when a usage check, a memory publication or the cost cap refuses a request's setup before its run. The read-only `Agent.refusalGeneration` counts the refusals the agent accepted, and input it withholds records the count it was withheld under. The ended refused run's last assistant message carries `errorDispatchRefused` (`TurnRecovery.isTerminalRefusal`). An explicit request carries the input held by refusals accepted before its explicit input entered the session; input that a later refusal holds waits for the next explicit request, and that refusal's hold stands. Held input that is still being prepared when the request goes out does not delay it, and waits for a later explicit request.

Input counts as sent only once the provider accepts the request that carries it: `Agent.onInputSent` reports a request's input messages when the request is accepted, that is when its provider stream starts or, with no start, when the loop takes a provider reply that is no error or abort as its answer, before it records that reply, and live steering when the provider accepts it (`AgentSession` sets this callback on its agent). A late acceptance after that run's own refusal is ignored and spends no input authority. A request whose reply is re-sampled before its stream starts is not accepted and reports nothing itself; the re-sample sends its input again, and once the re-sample is accepted, its report includes that input. A request that a gate, a failure, an error or an abort ends, or an admission refuses, before it is accepted reports nothing and carries nothing. Uncarried input stays held where it waited: a next-turn message as a next-turn message, a background notice in the yield queue, an already-recorded prompt in the displayed transcript. A person's prompt sent while the refused run still unwinds carries the held input once, as one sent after the run ends does.

A direct prompt is recorded at run start, regardless of origin, unless earlier held-back derived context, queued input or returned asides delay its recording. An abort keeps the prompt and its prepared prelude displayed. A run refusal drops that prelude but leaves the prompt displayed and withheld from provider history.

Queued input refused or aborted before acceptance is requeued. Context prepared for that queued input is dropped and rebuilt on delivery, while context already held with it stays held. Pending tool-surface notices remain ordinary automatic input, not derived context.

Every scheduled continuation passes `AgentSession`'s post-prompt scheduler, which checks the hold before the task runs: TTSR interrupts and deferred notices, reminders, recovery retries and next turns the agent or an extension asked for do not run. Queue drains still deliver queued input that has authority; queued input without it is held, and the work own input starts leaves it queued. A custom message without authority that is sent to the idle session with `triggerTurn` (or as an idle aside) starts no turn: it waits as a next-turn message. `AgentSession.prompt()` and `promptCustomMessage()` input without authority waits as a held follow-up, with the prompt's `followUps` behind it in order. This covers goal continuations and an extension's plan-review picks and refinements.

The hold ends once an accepted explicit request leaves nothing held. Within the same live `AgentSession`, abort, a new session, branch or tree navigation, `/btw`, switching away and back, compaction and disposal do not end the hold. Held transcript records keep their hold by session entry ID across history rebuilds, and compaction keeps them unsummarized. Held background notices survive a new or switched session, and the next explicit request carries what is still held. Disposal discards in-memory history and queues, as described in the [SDK lifecycle guidance](./sdk.md#agentsession-lifecycle-and-disposal). A `/loop` iteration that ends refused pauses the loop, so its next iteration is dropped, not kept.

Already-recorded input belongs to its session's transcript. A new session or a completed switch parks those held records with the old session; a request in the new session cannot carry them. Switching back restores them, still withheld. An in-memory session with no file is not parked; a parked set is discarded once its session file is gone, and disposal clears all parked sets.

The hold is local to the session instance and does not persist across process restarts. Starting a new process with `--continue` creates a new session instance with no retained hold or withheld/released state. Saved withheld records reload as ordinary history and may enter automatic, own or side calls. Restarting is not explicit input authority.

A refused run takes the refused route even after a successful `yield`, so its turn is recorded and nothing is compacted for it. An admission refusal during compaction stops the operation without trying another model, V1 fallback or later provider path. Side requests (`compact()`, `navigateTree()` with a branch summary, `runEphemeralTurn()`, `generateTitle()`, `renameTitle()`) run after the refusal only with `origin: "outside"` or when a command the user ran makes them while its handler runs; every extension binding of them drops the origin. `/compact`, `/btw`, `/rename` and `/tan` that the person types still run. Only an explicit request (`/compact`, RPC compaction, an explicit prompt) can drop the refused message from the transcript. Dropping it does not end the hold, and a side request carries nothing held. Background work sends no request of its own: mid-run threshold compaction reads the run's `AgentTurnEndContext.canStart()` after the turn-end hook's awaits, speculative compaction is cancelled, cache warming stops, automatic session titles, title refreshes, subagent progress probes and the task label of a subagent that starts meanwhile are skipped (a skipped first title is tried again with the reply to the next request; an unlabeled subagent's row shows its assignment), and idle compaction, the idle recap, the advisor review and the TTSR judge wait.

The hold covers only what omp itself puts in a request: an installed extension that rewrites the provider payload in `before_provider_request` is outside it and can send anything, held input included.

Malformed-function failures that cannot replay their committed text preserve the turn and append a corrective developer reminder, capped at three continuations per prompt. These terminal-stop continuations are separate from the standard retry lifecycle.

Retry state is owned by `TurnRecovery`:

- retry attempt counter (`0` means idle)
- retry lifecycle promise and resolver
- retry backoff abort controller
- stored credentials that already failed with a usage limit in the current retry saga

Flow (`#handleRetryableError`):

1. Read the `retry` settings group and stop when retry is disabled (except the intrinsic one-shot Fireworks Fast-to-base fallback).
2. Increment the retry attempt and create the shared retry lifecycle promise on the first attempt.
3. Calculate whether the current model's retry budget is exhausted.
4. Classify the error, parse retry timing, and compute capped jittered backoff: `min(retry.baseDelayMs * 2^(attempt-1), 8000ms) * (75–100% jitter)`. Stale OpenAI Responses replay errors reset the provider session and use delay `0`.
5. For usage limits, apply a successful credential switch or banked Claude/Codex reset immediately when the corresponding reset policy permits it; otherwise wait for the earlier of the provider hint and the next temporarily blocked sibling credential. A claimed credential switch counts only when the failed request's stored credential has not already hit a usage limit in this saga: a repeat means selection served the same account again, so recovery takes the no-sibling path (wait, fail fast, or model fallback). That record starts over when a saga starts, when a user prompt starts, when the retry is cancelled (`abortRetry()`), and when retry machinery changes the model: a fallback applied by recovery or the usage-aware preflight, the Fireworks Fast-to-base switch, or the primary restored after its cooldown. A model change the user makes mid-saga does not reset it. A banked reset removes its credential from the record.
6. A `reasoning_extraction` classifier refusal of a request that replayed other models' reasoning as text (`demotedReasoningBlocks > 0`), with retry budget left and reasoning not already omitted for that model, is retried once on the same model with delay `0` and that reasoning omitted (`omitDemotedReasoning`), before any unchanged resend or fallback chain. The category itself proves the classifier, even for a model the catalog does not recognize. The session keeps omitting the reasoning for its main and side requests on models the catalog marks as running that classifier or that have made such a refusal. A resumed session restores this decision from refusals recorded on its branch. A refusal that outlives the strip can use the shared unchanged-resend allowance before the next step.
7. When allowed, consult configured model fallback chains. `retry.fallbackOn` decides whether this error class may (`any`, `usage-limit`, `except-usage-limit`). A switch uses delay `0`; once the same-model refusal allowance and demoted-reasoning repair are spent, classifier refusals otherwise only continue when a credential or model switch succeeds. Account-policy denials require such a switch regardless of refusal metadata. Thinking-loop redirects stay on the same model; for non-billing rate/usage limits, a temporarily blocked sibling credential within the wait cap is preferred over model fallback.
8. If the current model's retry budget is exhausted, stop unless a model switch or confirmed credential reset permits continuation. A fallback model receives a fresh retry budget; credential recovery keeps the cumulative count. Known thinking-only stream-close routes have a one-retry cap rather than the full configured budget.
9. If the final delay exceeds `retry.maxDelayMs` and no credential/model switch happened, emit final failure without sleeping, except an authoritative usage-reset wait explicitly allowed by `retry.waitForUsageReset`.
10. Record the recoverable error, emit `auto_retry_start`, and remove the failed assistant from active context unless preserving a resolved interrupted tool turn or proven-unexecuted tool-call/result pairs.
11. Sleep with abort support, then schedule `agent.continue()` through the post-prompt task scheduler for the same prompt generation.

Billing-cap errors (`billingCap`) still go through credential rotation and permitted reset recovery first. If those checks do not recover the request, `waitForSiblingCredential` does not block an otherwise permitted configured model fallback (`!waitForSiblingCredential || billingCap`). This exception does not assume that sibling credentials share a billing scope or cannot recover the requested model. If no credential recovery or permitted fallback succeeds, the billing error terminates rather than sleeping for a guessed reset.

A rate limit (HTTP 429 other than a usage limit) waits on the same model while another attempt is available and the stated wait fits `retry.maxDelayMs`. Only spent attempts or a longer stated wait consult the fallback chain, unless `retry.rateLimitWalksChain` opts out of that wait. A rate limit never walks the chain when the context the next turn sends exceeds `retry.rateLimitFallbackMaxContextTokens`. That count includes a prompt no request has answered yet and reflects the latest compaction; it excludes failed output the retry removes.

### What resets retry counters

`#retryAttempt` resets to `0` in these cases:

- first successful non-error, non-aborted assistant message after retries started (emits `auto_retry_end { success: true }`)
- retry cancellation during backoff sleep
- max retries exceeded path
- max delay exceeded path
- classifier refusal or hard error with no fallback model applied
- a later error settles without retry or compaction continuation

The retry promise resolves and clears whenever the chain ends.

## Backoff and max-attempt semantics

Settings:

- `retry.enabled` (default `true`)
- `retry.maxRetries` (default `10`)
- `retry.baseDelayMs` (default `500`)
- `retry.maxDelayMs` (default `300000`, 5 minutes; `<= 0` disables the fail-fast cap, and a run then waits for a cooling route without a bound)
- `retry.waitForUsageReset` (default `false`; allows provider-timed usage resets to exceed the delay cap)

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

Delay override inputs can come from parsed retry headers (`retry-after-ms`, `retry-after`, `x-ratelimit-reset-ms`, `x-ratelimit-reset`) or usage-limit backoff. Without provider timing, recognized concurrency/rate-limit reasons can impose their own wait windows. An Anthropic credit-balance rejection waits at least 30 seconds, or longer when a provider hint asks for it, then adds up to 7.5 seconds of jitter (`calculateCreditBalanceBackoffMs`). The default budget of 10 retries therefore waits at least 5 minutes in backoff before the error surfaces, and simultaneous failures are spread across a window. If `retry.maxDelayMs` permits the minimum but not the full jitter window, jitter stops at that cap. Those 5 minutes are backoff time, not a limit on elapsed time: request time adds to it, provider-internal retries (for example of a 503) use their own counter, and a model fallback starts a fresh budget. The 30-second floor is a heuristic from two observed outages, not a measured maximum outage length. Credential/model fallback switches set delay to `0`; otherwise parsed hints can extend the capped local delay.

A wait inferred from an error category, with no provider timing, is a heuristic. It is capped at `retry.maxDelayMs` rather than reported as a provider-requested wait that ends the turn.

A rate limit after visible text waits and continues the answer on the same model instead of sending that text again. Text-only answers receive `prompts/system/rate-limit-continue.md`; completed tool calls continue from their results, with unexecuted calls reissued rather than run twice. Each attempt counts against `retry.maxRetries`; a stated wait past `retry.maxDelayMs` or spent attempts ends the turn with the provider's error. These continuations never walk `retry.fallbackChains`, even with `retry.rateLimitWalksChain` enabled. A later rate limit before any continuation text stays on that model too; an overload, server error or usage limit may walk the chain as after a stream stall.

If the delay exceeds `retry.maxDelayMs` and no switch succeeds, retry normally fails immediately. `retry.waitForUsageReset: true` permits a longer usage-limit wait only when timing is authoritative (parsed provider reset timing or a complete usage-report future reset), not a guessed exhaustion backoff. Long waits remain abortable and are chunked to avoid timer overflow; they also hold unattended/subagent runs.

Usage-limit waits run to a wall-clock deadline, so time the machine spends asleep counts toward the reset; ordinary backoff stays monotonic.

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

- replaces the active working row with `ctx.showWorking("retry", ...)`
- supplies the attempt, retry limit, delay and reason to the working row's `retry` variant

`Esc` cancellation dispatches on live session state rather than a swapped handler: the input controller checks `viewSession.isRetrying` and calls `viewSession.abortRetry()` (alongside its compaction/handoff abort checks).

On `auto_retry_end` (`#handleAutoRetryEnd`), it clears the retry working row with `ctx.clearWorking("retry")`.

Text print mode (`omp -p`) writes the same notice to stderr on `auto_retry_start`, one line per retry, and leaves stdout to the answer: `Retrying (attempt/maxAttempts) in Ns: <reason>`.

A subagent's row in the parent's `task` card shows the same state as `retrying attempt/maxAttempts in Ns: <reason>`, and `auto-retry gave up after N attempts: <reason>` once it stops; the native (Tern) task view and the `omp cleanse` board use the same reason. When the error is a provider's `<status> <JSON body>`, the reason is the status and the body's `error.message`, not the start of the JSON envelope.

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

`AgentSession.waitForIdle()` drains core streaming, pending advisor card events, internal session event handlers, and deferred recovery. It rechecks for streaming and event handlers started during settlement. This keeps a successful retry's `auto_retry_end` observable before the caller unsubscribes, without changing retry policy or the ordering of `agent_end` relative to `auto_retry_end`.

This barrier does not await arbitrary asynchronous work started by public subscribers. Call it outside callbacks whose completion the session itself awaits; otherwise the drain can wait on its own caller. The barrier has no timeout of its own, so hosts still need an external deadline for stalled work.

## Controls: settings and RPC

### Configuration knobs

Defined in `packages/coding-agent/src/session/settings.ts`:

- `retry.enabled`
- `retry.maxRetries`
- `retry.baseDelayMs`
- `retry.maxDelayMs`
- `retry.waitForUsageReset` (default `false`)
- `retry.modelFallback` (default `true`; gates configured retry model-fallback switching)
- `retry.fallbackOn` (default `"any"`; `"usage-limit"` or `"except-usage-limit"` restrict which errors walk the chains)
- `retry.rateLimitWalksChain` (default `false`; `true` walks the chain as soon as a rate limit fails the turn instead of keeping the failing model for its whole retry budget, except for a rate limit after visible text, which still waits and continues on the same model)
- `retry.rateLimitFallbackMaxContextTokens` (default `100000`; a rate limit never walks the chain for a larger context, and the turn ends with the provider's error once the same-model attempts are spent)
- `retry.fallbackChains`
- `retry.cyberPolicyCooldownMs` (default `3600000`, 1 hour; how long a `cyber_policy` refusal cools every OpenAI route and every route the catalog cannot classify)
- `retry.fallbackNotice` (default `false`; `true` gives the session's context one hidden notice naming the model that now serves it, and why, each time a retry fallback moves it to another model or back to its primary, once a turn on that model has been served)
- `retry.usageAwareFallback` (default `false`; runs a preflight for supported coding-plan usage reports; after a failed request, the fallback walk skips a model whose usage is spent; an account-policy, plan or 401 block does not count, since it lasts minutes, not a quota window)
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

- `auto_retry_start { attempt, maxAttempts, delayMs, errorMessage, errorId?, preserveFailedTurn }` (`errorMessage` is the failed turn's own text, without omp's display additions)
- `auto_retry_end { success, attempt, finalError?, kind?, resetAtMs?, retryErrors? }`
- `retry_fallback_applied { from, to, role, reason? }`
- `retry_fallback_succeeded { model, role }`

`preserveFailedTurn` is true when the failed assistant turn and its tool results
stay in the retry's request (a resolved interrupted tool turn, or tool calls
proven unexecuted), and false when the retry drops that turn.

`from`, `to`, and `role` retain their existing selector semantics.
The optional `reason` explains the decision using the triggering health snapshot
or provider error. The TUI displays a sanitized, bounded preview below the
source-to-target warning; extensions and RPC receive the complete reason.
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

- On max-exceeded, max-delay failure, or cancellation, `auto_retry_end.success === false`
- A failure that ended on a provider error carrying an error id has `kind`: `AIError.stringify` of the final error id, i.e. kind labels joined by `|` (e.g. `usage-limit`, `transient|usage-limit`), or `status:<code>` for an error known only by its HTTP status; test membership, not equality. Cancellation, the empty-stop cap and local continuation failures carry none
- The max-exceeded and max-delay failures also carry `resetAtMs`, the latest reset the provider stated for the failing credential: a parsed reset hint from the error text, a complete usage-report window, or an earlier provider-timed block on the same credential. It is never the wait recovery computed, so a sibling account's block, a merged heuristic block and the retry backoff do not set it; with no provider-stated reset, or one outside the `Date` range, it is absent. It covers only the account this run used; another stored account may become usable sooner
- A subagent copies `kind` and `resetAtMs` into its task result's `retryFailure`, and the parent's `<task-result>` shows them as `<retry-failure kind="…" reset-at="…" />`
- TUI shows: `Retry failed after N attempts: <finalError>`
- Extensions/hooks receive `auto_retry_end` with same fields
- RPC consumers receive same event object on stdout stream

## Permanent stop conditions

Retry stops and will not auto-continue when any of these occur:

- the request ended with a terminal admission refusal (`TurnRecovery.isTerminalRefusal`), regardless of retry or fallback settings
- `retry.enabled` is false (except intrinsic Fireworks Fast-to-base degradation and independent terminal-stop handling)
- error is not retry-classified and no eligible hard-error model switch succeeds
- error is context overflow (delegated to compaction path)
- max retries are exceeded and no fallback model is available
- provider-requested delay exceeds `retry.maxDelayMs`, no credential/model switch is available, and the authoritative usage-reset opt-in does not apply
- user cancels retry (`abort_retry` or `Esc` during retry loader)
- global abort (`abort`) cancels retry first

A new retry chain can still start later on a future retryable error after counters reset.

## Operational caveats

- Classification uses normalized `AIError` flags/status plus provider-aware text fallback; it is not limited to structured errors or to regex matching alone.
- Retry strips the failing assistant error from **runtime context** before re-continue, but session history still keeps that error entry. When the retry chain eventually succeeds, each persisted error entry from the chain is marked with a `retryRecovery` marker (`status: "recovered"`, plus kind/attempt/note and the superseding message; entries whose error was rendered moot carry `status: "superseded"` instead). The terminal transcript and session tree show a dim note with a preview of the error. For model fallback, it names the successful request's provider/model route, not the upstream model chosen by that provider. This display works both live (via the success event's `retryErrors`) and after reopening the session. The error entries remain excluded from rebuilt LLM context.
- A failed turn kept in runtime context and continued from is an exception to that exclusion. The next successful turn of the same prompt marks it `continued: true` if context still holds it, including after a manual `/retry`. Its tool results then remain in rebuilt context too; the marker changes no display. Kept turns dropped before success, and sessions written before this marker existed, retain the earlier exclusion rule. Recovery and continuation marks of the same successful turn are written together.
- Continuation reminders (`rate-limit-continue.md`, `stream-stall-continue.md`, `malformed-function-call-retry.md`) are persisted as hidden `continue-reminder` custom messages immediately after the turn they follow. The model reads the same developer reminder after resume, reload or compaction, and rebuilt context keeps a reminder only while it keeps that turn.
- `RpcSessionState` currently exposes `autoCompactionEnabled` but not an `autoRetryEnabled` field; RPC callers must track their own toggle state or query settings through other APIs.
- A `model_change` entry with no flag records the requested model. When a run's route moves onto a fallback because a request failed or the router passed over a candidate (a cooldown, a missing credential, spent usage, the effort cap), the transcript also gets a `model_change` for that route: role `fallback`, flagged `resolvedModelIsFallback`, with its cause in `fallback` (`from`, `trigger`, `reason`; see [`session.md`](./session.md#model_change)). The trigger is `request-error` or `agent-loop` for a failed turn, `usage-preflight` for spent usage or usage at its reserve, `missing-credential` for a provider without a usable credential, `effort-cap` for a model with no effort at or under the session's effort cap (`reason` names the cap and that model), and `request-error` for a cooling route. A move records one entry, from the model it left to the route that serves, with the failed request's cause, else the reason of the first model the router passed over (normally the requested model). Each other model the effort cap passed over before that route gets one more flagged `fallback` entry naming the same route, with `from` that model, trigger `effort-cap` and a `reason` naming the cap and that model; when the cap passed over the requested model, the move's entry is its entry, so a move past one capped model writes one entry. A model with an effort at or under the cap serves at its effort clamped to the cap: no move and no entry. When a run's route goes back to the requested model after a recorded move, the transcript gets an unflagged `model_change` for the requested model under the same `fallback` role, marked `fallbackReturn`, so a reader of the newest entry stops reporting the fallback even before the requested model has served. A restore (a resume, a session switch, a revived subagent) passes over these `fallback`-role records, the flagged entries and the marked return, and nothing else, so it restores the requested model's own entry: the configured default, or a session-local pick (`temporary`, a prewalk hand-off). A flagged entry under another role (a startup replacement an older build wrote) is no such record, and a restore reads it as before. A context promotion, which writes the `fallback` role unflagged and unmarked, still restores the default. A restore also undoes a fallback's own thinking level: when the newest thinking entry directly follows a flagged entry, it restores the newest level anything other than a fallback set (a person's change, one made between two moves included, or the level in effect at a model change that is no move). Right after a move the transcript repeats the session's newest thinking level, so a level a person sets next does not directly follow the move and is kept. Each reply records the model that answered it. Every route choice (a run's, an advisor batch's, a side request's) passes over a candidate whose resolved model is in cooldown, whatever spelling resolves to it: a role alias such as `pi/default`, a spelling without the catalog revision suffix (`google-vertex/claude-opus-4-8` for `claude-opus-4-8@default`), a dotted spelling (`anthropic/claude-fable-5.1`), a wire-route id, a Bedrock inference profile, or a spelling without the `@upstream` route that the model's routing adds. A cooldown is kept per route, so an entry that names another route of the same model is still tried. The return to the requested model waits the same way: the first run after the cooldown of the model the requested selector resolves to ends goes to it, also when the selector is a role alias such as `pi/slow`. The return honours disposal and prompt-setup cancellation and does not switch models after either.
- A same-provider Anthropic fallback candidate is skipped while the latest assistant turn carries signed or redacted thinking from a different model and another attempt on the signing model follows; a classifier refusal, account-policy denial, non-retryable error, wait past `retry.maxDelayMs`, spent retry budget, or (only when `retry.rateLimitWalksChain` is `true`) a rate limit on the signing model moves to that candidate, and Anthropic drops the earlier thinking blocks the new model cannot read. The exception is a usage-limit wait past `retry.maxDelayMs` that the authoritative usage-reset opt-in (`retry.waitForUsageReset`) waits out: the signing model is retried after the reset, so the candidate stays skipped.
- A classifier refusal's credit keeps the signed-thinking hold only while a catalog-permitted target in the current candidate walk can serve. The probe uses the same admission checks as actual selection. When no target passes, credit does not block an otherwise usable non-target. A credential-probe failure makes that target unavailable. Actual selection still reports a non-missing-key error when it reaches that candidate. The probe does not apply a fallback, consume credit, or record context-fit rejections. With `retry.usageAwareFallback` on, when the walk reaches a fallback whose usage is spent and finds no other fallback from it (below), the credit counts as absent: the same-provider Claude models it held back are tried in chain order.
- After a classifier refusal, no fallback in the same turn sends a request to a model that refused in it, under any name: a role alias such as `pi/default`, another spelling or route that resolves to it, or the same model served by another provider. This holds for the refusal's own walk down the chain (each model is visited at most once per turn), for the walk after a later failure of any other kind, for the step past a spent fallback (below), and for the switch before a model call with `retry.usageAwareFallback` on; each goes on to the next entry instead. The record lasts until the retry saga ends. The same model on another provider, or a spelling or route of it, shares a catalog product key (`productIdentityKey`) with it: its class, family and revision and the words that name the product in an id, read from the model's name on (a vendor or region prefix is left out), without the words that name only a route (`batch`, `flex`, `priority`, `discounted`, `cheaper`, `latest`, `highspeed`, `nothinking` and `non-reasoning`, `fast` except for xAI, and `turbo` for Qwen only) or the catalog's own variant and effort words, except `max`, which stays a product word for OpenAI (GPT-5.1 Codex Max) and in an id that starts with `qwen` (Qwen Max); for example, `anthropic/claude-opus-4-8`, `google-vertex/claude-opus-4-8@default` and `openrouter/anthropic/claude-opus-4.8-fast` share one key. The walk records two keys of the model that refused and compares them with two keys of each fallback (`productIdentityKeys`): the key of the id the provider is sent and the key of the model's own catalog id. So after a refusal from `openai/gpt-5.6-luna-pro`, which OpenAI sends as `gpt-5.6-luna`, the walk passes over `openrouter/openai/gpt-5.6-luna-pro` and `openai/gpt-5.6-luna`, and after a refusal from `openrouter/openai/gpt-5.6-luna-pro` it passes over `openai/gpt-5.6-luna-pro`. Different products that share a class, family and revision have different keys, so a refusal from `gpt-5.6` still lets the walk ask `gpt-5.6-sol` or `gpt-5.6-luna`, and a refusal from `gpt-5.1-codex-max` still lets it ask `gpt-5.1-codex`. A model the catalog gives no family or no revision is matched by provider and id only.
- Usage-aware preflight runs before a provider request when `retry.usageAwareFallback` is enabled. It prefers healthy same-provider coding-plan accounts before configured model fallback; ordinary configured API keys are excluded. Unknown/unmapped usage fails open. `retry.modelFallback` gates model switching, not the preflight's account selection or `"fail-closed"` policy. At the reserve threshold, `"confirm"` asks interactive sessions and keeps the current model when declined; sessions without a confirmation UI automatically apply an eligible fallback. `"auto"` applies an eligible fallback without asking. `"fail-closed"` rejects reserve or depleted usage instead of spending it or selecting a fallback; the fallback walk after a failed request differs (below). Before a turn (a prompt, a triggered message, a resume), that refusal is the stop `no_route` (not retryable, `route` the requested model, `reason` the `Usage preflight blocked:` text), and the turn ends as a run whose route hook finds no route ends: the run starts, records the prompt or message in the session and its file, and ends before any request with that stop on `agent_end` and a `model-router` notice. So `prompt()` resolves, the RPC `prompt` command reports the stop, and `resume()` and a turn an extension's send with `triggerTurn` asks for reject with the `ModelCooldownError` that carries it; the input stays in the session for the next turn. An automatic continuation the check refuses (a retry, a queued-message drain, a stop hook's continuation) starts no run. Depleted usage under the other policies applies an eligible fallback without a reserve confirmation. After a failed request, the fallback walk reads usage the same way, for the fallback it would switch to once that fallback has passed the walk's other checks and its key read. That fallback's usage is spent when an exhausted quota window or a usage-limit block holds each of its accounts. An account-policy, plan or 401 block does not count (it lasts minutes, not a quota window), because the walk must still reach the other accounts and models of that provider. When the walk reaches a fallback whose usage is spent, it sends no request there and takes the fallback that the search of the check before each model call finds from that model, by that search's rules with four differences. First, only a fallback whose usage is spent is skipped: one at the reserve or with unknown usage is taken, whether the walk reaches it before a spent fallback or after one, and the check before its model call then applies `retry.usageReservePolicy` to it (under `"fail-closed"` that check rejects a fallback at the reserve, and the turn ends on its `Usage preflight blocked:` error). Second, the walk takes what the search finds under every reserve policy, where under `"fail-closed"` the check itself picks nothing for a depleted model and rejects the request. Third, after a usage limit whose wait is past `retry.maxDelayMs` on a provider whose catalog rules set `long-usage-limit-fallback` (OpenCode Go), the walk passes over every model of that provider, and so does the search; when the walk switches, that exclusion also binds the check before the next model call, which then passes over that provider's models too, and no later check. Fourth, after such a limit the walk wraps around each chain to the entries before the failed model, and the search wraps around each chain it reads to the entries before the spent model. As in that search, a fallback whose key read fails is passed over, and so are a fallback whose resolved model is in cooldown and a model that refused in the turn (above); the spent model's own chain is read as well, and no refusal credit holds a model back. When the fallback it takes names no thinking level, it takes the level the switch onto the spent fallback would have set: that fallback's selector's level, else the session's, clamped to the effort ceiling and to what the spent model supports (no level when the spent model has no thinking). If that search finds none, the models a classifier refusal's live fallback credit held back are tried in chain order, by the same rules and at the session's level; else the walk switches to no model and the retry goes on as with no fallback left. If the fallback it takes is the model already in use, with no level in its entry or with the level in use (only after a failure other than a refusal, when the cooldown that failure put on the model ended while the walk read usage and keys), the walk makes no switch and the retry counts as none: as with no fallback left, that model's own retry budget and backoff apply, and a spent retry budget ends the turn. The walk sends no request to a Codex fallback whose usage is spent, so `codexResets.autoRedeem` does not spend a saved reset for that fallback after a walk. The check before a turn works the same way.
- A run passes over a candidate that has no usable credential (the chain is gated by `retry.modelFallback`) instead of failing with `No API key found`, and the first run after the requested model's credential returns goes to it again. A key that may come back without the user configuring one (a `!command` apiKey that produced nothing, stored credentials that exist but cannot serve, or an OAuth login a failed refresh disabled) skips this check: the turn's key resolution then fails with a transient `CredentialUnavailableError`, which auto-retry retries like any transient error. A login a failed refresh disabled stops counting once the same account is later removed, logged out, or replaced by a new login; removing or logging out of another account leaves it counted (a credential without an account identity matches every account of its provider). A session's OAuth account pool with no account that can serve is retried the same way only while one of its accounts is stored and active, or was disabled by a failure that nothing has cancelled since; a pool whose accounts the user removed or logged out fails at once. A turn that runs out of retries on it stays resumable with `omp --restore`.
- Prompt setup reads the key of the route that serves the session. When that route has none, the prompt goes on when the next run can be served without it: the run's choice, the requested model first, finds another candidate with a key, or one that cools. So when the requested model's cooldown has ended and the fallback that served meanwhile lost its key, the next run goes to the requested model.
