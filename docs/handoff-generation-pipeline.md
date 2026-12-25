# `/handoff` generation pipeline

This document describes how the coding-agent implements `/handoff`: trigger path, oneshot generation, in-session compaction commit, persistence, and UI behavior.

## Scope

Covers:

- Interactive `/handoff` command dispatch
- `AgentSession.handoff()` → `SessionMaintenance.handoff()` lifecycle
- `SessionHandoff.generateDocument(...)` and `generateHandoffFromContext(...)` request shape and compatibility retry
- How the handoff document is committed as a compaction entry
- UI behavior for success, cancel, and failure

Does not cover:

- Generic tree navigation/branch internals
- Session commands (`/new`, `/fork`, `/resume`)

## Implementation files

- [`src/slash-commands/builtin-registry.ts`](../packages/coding-agent/src/slash-commands/builtin-registry.ts)
- [`src/modes/controllers/command-controller.ts`](../packages/coding-agent/src/modes/controllers/command-controller.ts)
- [`src/modes/controllers/input-controller.ts`](../packages/coding-agent/src/modes/controllers/input-controller.ts)
- [`src/session/session-handoff.ts`](../packages/coding-agent/src/session/session-handoff.ts)
- [`src/session/session-maintenance.ts`](../packages/coding-agent/src/session/session-maintenance.ts)
- [`src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts)
- [`packages/agent/src/compaction/compaction.ts`](../packages/agent/src/compaction/compaction.ts)
- [`packages/agent/src/compaction/messages.ts`](../packages/agent/src/compaction/messages.ts) — method-specific handoff context wrapper
- [`packages/agent/src/telemetry.ts`](../packages/agent/src/telemetry.ts) — instrumented oneshot and transient retry
- [`src/session/session-manager.ts`](../packages/coding-agent/src/session/session-manager.ts)

## Trigger path

1. `/handoff` is declared in the builtin slash-command registry with optional inline hint `[focus instructions]`.
2. The registry's TUI handler clears the editor and calls `handleHandoffCommand(customInstructions?)`.
3. `CommandController.handleHandoffCommand` refuses while the current response is streaming, then takes the session's maintenance record (`beginManualPass`) before anything else; a refusal (another pass holds the session) changes nothing.
4. `SessionMaintenance.handoff()` counts the message entries behind the record's barrier, after it settled the stored prompt and read the older entries. Fewer than two ends the record as a no-op (`Nothing to hand off (no messages yet)`), which the terminal shows as a warning.

Every other entry point takes the record the same way, synchronously when it is dispatched: RPC's direct `handoff` frame in its serial place, and `/handoff` over RPC, ACP and print before it runs (over RPC, before it goes to the background). RPC and the text-mode `/handoff` also refuse while a response streams, before they take the record. `session.handoff()` called without a record (SDK) takes one itself and has no streaming gate: direct SDK callers must avoid invoking it during an active response.

## End-to-end lifecycle

### 1) Prepare the commit

`AgentSession.handoff()` delegates to `SessionMaintenance.handoff(customInstructions?, options?)`:

- Runs under the record its caller took (`options.pass`), or takes one itself. Taking it is refused before any side effect: `MaintenanceRefusedError("Session disposed")` after disposal began, the cancellation when the caller's `signal` already aborted, and `MaintenanceBusyError` while another record is held (`A handoff is already in progress`, `Compaction already in progress`) or an automatic compaction installed its controller. Taking it stops an idle compaction that is still only reading the older entries and cancels any background speculative compaction.
- Reads the current branch, validates at least two message entries, and runs `prepareCompaction(...)` with the handoff method settings to compute `firstKeptEntryId` and `tokensBefore`; an empty preparation (e.g. right after a compaction) throws `Nothing to hand off (already compacted)`.

### 2) Generate the document

`SessionHandoff.generateDocument(customInstructions?, options?)` owns generation and the abort controller (`isGeneratingHandoff`):

- Requires a selected model. The handoff model is the route the model router answers for the session's requested model (not the route that served the last run, so a requested model whose cooldown ended serves it again), chosen before anything is built; it needs an API key/resolver.
- Builds the handoff request through the **same side-request pipeline a live turn uses**, shared with ephemeral turns:
   1. Renders the handoff prompt (`renderHandoffPrompt(...)` with optional focus, after secret obfuscation) and appends it as an agent-attributed `user` message to a snapshot of `agent.state.messages`.
   2. Converts the snapshot with `convertMessagesToLlm(...)` for the handoff model (the snapcompact archive view that model may read, session `transformContext`, LLM conversion with the images as that model reads them, and obfuscation).
   3. Builds provider `Context` with `agent.buildSideRequestContext(llmMessages, { model })` — for the handoff model: its tool dialect (an owned dialect sends no native tools, and its history goes out in the dialect as the loop sends it), its tool-description pruning, normalized history and provider-context transforms matching the loop, told the request is a side request, so it drops the images the conversation drops and changes none of its drops. It carries the system prompt the agent holds, the one the live requests send (a run's `before_agent_start` override included), so the handoff request continues the prefix those requests wrote; the committed summary is the document's text alone, so it inherits no override.
   4. Builds simple-stream options with the live provider cache key, a unique side `sessionId` (`<sid>:side:<snowflake>`), service tier/payload hooks, `preferWebsockets: false`, `initiatorOverride: "agent"`, and the abort signal.
- Obfuscates the final provider context and calls `generateHandoffFromContext(...)` through the host side-stream transport.
- Deobfuscates the returned handoff text.
- For auto-triggered generations with `compaction.handoffSaveToDisk`, writes a timestamped `handoff-*.md` artifact under the session's artifacts directory.

`generateHandoffFromContext(...)` lives in `packages/agent/src/compaction/compaction.ts` next to summarization. It issues an OTEL-instrumented `completeSimple`-equivalent oneshot against the caller-built `Context`, overriding the supplied stream options with clamped compaction reasoning and `toolChoice: "none"`.

If a provider rejects explicit `toolChoice: "none"` because it supports only automatic tool choice, the function retries once with `toolChoice: "auto"`. Tools remain present for cache-prefix compatibility, but returned tool-call blocks are ignored; only text blocks are joined.

Each tool-choice lane also opts into the shared transient oneshot retry policy (three attempts, 500ms base backoff, honoring provider retry timing). This is separate from the session's `auto_retry_*` lifecycle.

```ts
await generateHandoffFromContext(context, model, {
	streamOptions,
	completeImpl,
	telemetry,
	thinkingLevel,
});
```

`generateHandoff(messages, …)` remains exported for downstream callers. It constructs a basic context from `systemPrompt`, `tools`, and `convertToLlm`, then delegates to `generateHandoffFromContext`; coding-agent uses the context-aware function so host transforms, obfuscation, side-stream routing, and cache keys match live turns.

Important generation properties:

- The request shares the live provider cache prefix because the `Context` is built by the identical transform + normalization pipeline the loop uses, and routed with the same `promptCacheKey` the turn used.
- The handoff instruction is a trailing `user` message, not a developer message, so the cached prefix remains aligned with the prior turn (the trailing message is the only divergence point).
- `toolChoice: "none"` prevents intentional tool dispatch on normal providers; the compatibility retry uses `"auto"` only after an explicit-tool-choice rejection.
- Returned assistant content is filtered to text blocks and joined with `\n`; tool-call blocks are ignored.
- `stopReason === "error"` after the compatibility retry throws a generation error.

Capture is direct from the oneshot response; no agent-loop events or latest-assistant-message scan are involved.

### 3) Cancellation checks

An explicit user cancellation throws `Error("Handoff cancelled")`. Harness-initiated aborts preserve a supplied reason, or surface `Handoff aborted by session` when none is supplied. A manual handoff whose generation is empty/whitespace-only throws `Handoff generation produced no content`; auto-handoff returns `undefined` so maintenance can advance to the next configured method.

- caller signal aborts the handoff controller and forwards its reason
- `completeSimple(...)` receives the abort signal
- direct `abortHandoff()` or an unreasoned caller signal is normalized to `Error("Handoff cancelled")`
- harness abort reasons and provider failures (including provider `AbortError`s) surface verbatim

`SessionHandoff.generateDocument()` always clears the abort controller in `finally`.

### 4) Commit as a compaction entry

If text was generated and not aborted, `SessionMaintenance.handoff()` commits the document on the **current** session:

1. Wraps the document as a compaction summary: `upsertFileOperations(document, readFiles, modifiedFiles, …)` appends the cumulative `<files>` tag from the preparation's file operations; `{ readFiles, modifiedFiles }` becomes the entry `details`.
2. Appends a regular `CompactionEntry` through `appendCompaction(summary, undefined, firstKeptEntryId, tokensBefore, options)`, with `details`, `fromExtension: false`, `method: "handoff"`, and a projected `tokensAfter` count.
3. Rebuilds the display context, replaces live agent messages, re-anchors stats (`rebaseAfterCompaction`), resets the plan reference, advisor runtimes (`"handoff"`), and todo phases, and closes provider sessions whose history was rewritten.
4. Emits the `session_compact` extension hook with the saved entry.
5. Returns `{ document, savedPath? }`.

The session id, session file, transcript scrollback, and provider prompt-cache key are all unchanged. Recent history from `firstKeptEntryId` onward is kept verbatim, exactly like every other compaction method; only the summarized prefix is replaced by the document.

From the moment the record is taken until the commit or a failure, a prompt waits (`waitForMaintenanceCleanup`), and so do the idle turn starters that read `waitForContextReplacement`: an extension message that asks for a turn (`triggerTurn`) or an aside, an IRC wake, and a background job's delivery. The turn each one starts sends the compacted conversation. `isCompacting` is true while the record is held, so the TUI queues input typed in it. The span starts before the handoff settles a resumed session's stored prompt and reads the entries before its newest compaction; a cancel (see [Cancellation semantics](#cancellation-semantics)) during those steps ends the handoff at once, before it generates, and the step it waited on finishes unwatched; a cancel that lands after the document came back ends it before the entry is appended. A run that already streams when the handoff commits keeps sending the history it started with until it ends.

On LLM conversion, `method: "handoff"` selects `packages/agent/src/compaction/prompts/handoff-summary-context.md` instead of the generic compaction wrapper. This identifies the document as a prior agent instance's working context rather than fresh user instructions.

### Automatic handoff

Manual `/handoff` works regardless of the context-maintenance method order. To use this pipeline automatically, include `handoff` in `compaction.methodOrder` (the default order is `remote`, `snapcompact`, `handoff`, `shake`, `soft`). Threshold-triggered handoffs (post-turn, pre-prompt, mid-turn) and `incomplete` recovery generate and commit the document inline; a post-turn handoff completes before the run's `agent_end` settles. Input `overflow` skips handoff generation because the request would carry the same oversized input — but an already-armed speculative handoff result can still be applied during overflow recovery.

Async compaction (`compaction.asyncEnabled`) may also generate the handoff document speculatively in the pre-threshold band and commit it instantly when the threshold is crossed; see `docs/compaction.md`.

If auto generation returns no document, maintenance advances to the next configured method. `compaction.handoffSaveToDisk` defaults to `false`; when enabled, only auto-triggered handoffs write the extra markdown artifact.

## Controller/UI behavior

`CommandController.handleHandoffCommand` behavior:

- Refuses with a warning when `session.isStreaming` — finish or abort the response before handing off.
- Takes the session's maintenance record before anything else. A `MaintenanceBusyError` (another pass holds the session) shows `showWarning("<message>; try /handoff again when it ends.")` and changes nothing else: no loader, and queued input stays queued for the holder's release.
- Does not count messages: the session counts them behind its barrier.
- Shows a status loader: `Generating handoff… (esc to cancel)`.
- Calls `await session.handoff(customInstructions, { pass })` with the record.
- If result is `undefined`: `showError("Handoff cancelled")`.
- On success:
   - clears transient session UI and re-renders the session, which now shows the handoff compaction divider
   - invalidates status line and editor border
   - reloads todos
   - appends `Context handed off and compacted in place`
   - shows `savedPath` when the result includes one (manual `/handoff` normally has none)
- On exception:
   - if message is `"Handoff cancelled"`: `showError("Handoff cancelled")`
   - a `MaintenanceBusyError` (another pass holds the session): `showWarning("<message>; try /handoff again when it ends.")`
   - otherwise: logs the error and calls `showError("Handoff failed: <message>")`
- Stops the handoff loader in `finally`, clears the status container unless a live retry/compaction loader owns it, and reconciles the working animation. A successful command requests a full transcript render with cleared terminal scrollback.
- Releases the record after the replay, on every exit: input typed while the pass ran goes to the agent first, once and in order, then input other surfaces queued meanwhile.

Manual `/handoff` does not stream the generated document into chat. A cancellable loader remains visible while the oneshot request runs, and the chat is rebuilt after the commit completes.

## Cancellation semantics

### Every cancel goes through the record

A manual handoff ends at once, and appends nothing, when its record is cancelled by any of:

- `abortHandoff()` or `abortCompaction()` (interactive Esc; `/new` and reset)
- `AgentSession.abort(...)` (an RPC `abort` frame, an extension's `ctx.abort()`, the harness), with its reason, or `Handoff aborted by session` when none is given
- the caller's `signal` (SDK, the RPC and ACP `/handoff` request's cancel)
- the session's disposal (`beginDispose()`)
- RPC: an `abort` or `abort_and_prompt` read after a direct `handoff` frame, and stdin closing, which cancels a direct or slash handoff that runs or waits before it commits
- ACP `session/cancel`: it stops the prompt turn's handoff, and also a handoff or compaction an extension or the SDK started while no prompt turn runs and nothing streams

`AgentSession` also exposes `isGeneratingHandoff`, true while generation is in flight. Direct `abortHandoff()` passes an unreasoned abort to `completeSimple(...)`; generation normalizes it to `Error("Handoff cancelled")`, and the command controller maps it to cancellation UI. `AgentSession.abort(...)` instead cancels with its harness reason (or `Handoff aborted by session`), so a later compaction cancellation cannot mask that failure as a user cancellation.

### Interactive `/handoff` path

`InputController`'s global `editor.onEscape` handler dispatches on live session state instead of swapping handlers: while `isGeneratingHandoff` is true, pressing Escape calls `session.abortHandoff()`, which aborts the `completeSimple(...)` request.

## Aborted vs failed handoff

Current UI classification:

- **Aborted/cancelled**
   - direct `abortHandoff()` (interactive Esc) triggers `"Handoff cancelled"`
   - an unreasoned caller signal also triggers `"Handoff cancelled"`
   - UI shows `Handoff cancelled`
- **Failed**
   - a harness abort reason, an empty manual generation, or any thrown provider error
   - UI logs the error and shows `Handoff failed: ...`

Empty generation on the manual path throws; auto-handoff returns `undefined` only for its next-method fallback.

## Short-session and minimum-content guardrails

The session layer guards against low-signal handoffs: `SessionMaintenance.handoff()` counts the message entries after it settled the stored prompt and read the older entries, and fewer than two ends the record as a no-op (`Nothing to hand off (no messages yet)`). The terminal shows it as a warning; the text-mode `/handoff` (RPC, ACP, print) reports it as `Handoff failed: ...`.

## State transition summary

High-level state flow:

1. A slash command, an RPC frame or an SDK call takes the session's maintenance record (the TUI and RPC refuse first while a response streams).
2. The stored prompt settles and the older entries are read, behind the record's barrier; the message count runs here.
3. `prepareCompaction(...)` computes the cut (`firstKeptEntryId`, `tokensBefore`).
4. Generation controller created (`isGeneratingHandoff = true`); `generateHandoffFromContext(...)` sends a cache-aligned side request with bounded transient retries and a one-time `"auto"` tool-choice compatibility retry when required.
5. Assistant text blocks are joined; tool-call blocks are discarded; secret placeholders are restored locally.
6. If missing text → manual throws / auto returns `undefined`; if aborted → cancellation error. A manual handoff checks again after the document came back (Esc, `session.abort()`, the caller's signal, disposal) and appends nothing when one landed.
7. If present: append the `CompactionEntry`, rebuild the agent context, reset plan/advisor/todo runtime state, close rewritten provider sessions, emit `session_compact`.
8. Controller rebuilds chat UI and announces success.
9. The generation controller clears in `finally`.

## Known assumptions and limitations

- No structural validation checks that generated markdown follows the requested section format.
- Manual handoff has no streaming visibility; a cancellable loader is shown until the UI updates.
- Auto-triggered artifact write failure is logged and does not fail the handoff.
- Sessions created by older versions may still contain `custom_message` entries with `customType: "handoff"` from the previous new-session pipeline; they render and participate in context unchanged.
