# Extensions

Primary guide for authoring runtime extensions in `packages/coding-agent`.

This document covers the current extension runtime in:

- `src/extensibility/extensions/types.ts`
- `src/extensibility/extensions/runner.ts`
- `src/extensibility/extensions/wrapper.ts`
- `src/extensibility/extensions/index.ts`
- `src/modes/controllers/extension-ui-controller.ts`

For discovery paths and filesystem loading rules, see [`extension-loading.md`](./extension-loading.md).

For packaged user-facing extension CLIs/features, see [`user-facing-packages.md`](./user-facing-packages.md).

## What an extension is

An extension is a TS/JS module exporting a default factory. Factories may initialize synchronously or return a promise:

```ts
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function myExtension(pi: ExtensionAPI) {
	// register handlers/tools/commands/renderers
}
```

Extensions can combine all of the following in one module:

- event handlers (`pi.on(...)`)
- LLM-callable tools (`pi.registerTool(...)`)
- slash commands (`pi.registerCommand(...)`)
- keyboard shortcuts and flags
- custom message rendering
- session/message injection APIs (`sendMessage`, `sendUserMessage`, `sendUserInput`, `appendEntry`)

## Runtime model

1. Extension modules are imported concurrently; their factory functions then run sequentially in path order.
2. During that load phase, registration methods are valid; session action methods are not yet initialized.
3. `ExtensionRunner.initialize(...)` wires live actions/contexts for the active mode.
4. Session/agent/tool lifecycle events are emitted to handlers.
5. Registry tools are wrapped for extension interception (`tool_call` / `tool_result`).

```text
Extension lifecycle (simplified)

load paths
   │
   ▼
import modules + bind factories (no session actions)
   │
   ▼
ExtensionRunner.initialize(mode/session/tool registry)
   │
   ├─ emit session/agent events to handlers
   ├─ wrap tool execution (tool_call/tool_result)
   └─ expose runtime actions (sendMessage, setActiveTools, ...)
```

Important constraint from `loader.ts`:

- calling action methods like `pi.sendMessage()` during extension load throws `ExtensionRuntimeNotInitializedError`
- register first; perform runtime behavior from events/commands/tools
- `pi.exec()` is directly available during load; provider registration is queued until session setup
- child sessions reuse imported factories but bind fresh APIs and extension registrations; module-level variables remain shared across those sessions

## Quick start

```ts
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const z = pi.zod;

	pi.setLabel("Safety + Utilities");

	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.notify(`Extension loaded in ${ctx.cwd}`, "info");
	});

	pi.on("tool_call", async event => {
		const command = event.input.command;
		if (event.toolName === "bash" && typeof command === "string" && command.includes("rm -rf")) {
			return { block: true, reason: "Blocked by extension policy" };
		}
	});

	pi.registerTool({
		name: "hello_extension",
		label: "Hello Extension",
		description: "Return a greeting",
		parameters: z.object({ name: z.string() }),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			return {
				content: [{ type: "text", text: `Hello, ${params.name}` }],
				details: { greeted: params.name },
			};
		},
	});

	pi.registerCommand("hello-ext", {
		description: "Show queue state",
		handler: async (_args, ctx) => {
			ctx.ui.notify(`pending=${ctx.hasPendingMessages()}`, "info");
		},
	});
}
```

## Extension API surfaces

## 1) Registration and actions (`ExtensionAPI`)

Core methods:

- `on(event, handler)`
- `registerTool`, `registerCommand`, `registerShortcut`, `getShortcutConflict`, `registerFlag`
- `registerMessageRenderer`, `registerAssistantThinkingRenderer`, `registerAssistantTextRenderer`, `registerTranscriptPresenter`, `registerLinkScheme`
- `registerComposerShape`
- `setLabel`, `getFlag`
- `sendMessage`, `sendMessageConfirmed`, `sendUserMessage`, `sendUserInput`, `appendEntry`, `appendEntryConfirmed`, `registerCarryRule`, `registerSessionReducer`, `exec`
- `getActiveTools`, `getAllTools`, `setActiveTools`
- `getCommands`
- `getSessionName`, `setSessionName`
- `setModel`, `getThinkingLevel`, `setThinkingLevel`
- `getServiceTiers`, `setServiceTier`
- `registerProvider`, `unregisterProvider`
- `registerFileWriteFallback`, `registerFileDeleteFallback`
- `events` (shared event bus)

`ExtensionAPI` methods retain their extension binding when destructured or passed as callbacks.

`setLabel(label)` sets the extension's display label. It is not a session-entry
labeling action. `getAllTools()` returns tool schemas and source metadata, while
`getActiveTools()` returns enabled names.

`getServiceTiers()` returns a detached snapshot of the session's live per-family tier map. `setServiceTier(family, tier)` changes one family for subsequent requests; pass `undefined` to clear that session override. OpenAI accepts `auto`, `default`, `flex`, `scale`, `priority`, or `ultrafast`; Anthropic accepts `priority`; Google accepts `flex` or `priority`. Changes made while a response is streaming do not alter that in-flight request.

### Keyboard shortcuts

Register shortcuts in the extension factory; omp binds them before `session_start`, so a later registration applies on the next start.

`getShortcutConflict(chord)` returns `undefined` for a free chord, otherwise the first holder of:

- `{ kind: "reserved" }`: omp keeps the chord (see [Constraints and pitfalls](#constraints-and-pitfalls)); a shortcut on it is never bound.
- `{ kind: "keybinding", keybindings }`: keymap actions bound to it in the editor (Ctrl+Enter counts for approve and follow-up when their bindings are emptied). `app.*` actions usually take the key first where they apply; editing keys (`tui.editor.*`, `tui.input.*`, e.g. `alt+y` yank-pop) lose it to the shortcut.
- `{ kind: "extension", extensionPath }`: another extension's shortcut. When several extensions register one chord, in any spelling, only the last one loaded is bound.

Chords compare as the TUI matches them: `alt+ctrl+x` is `ctrl+alt+x`, and `?` also covers `shift+?`. The caller's own registrations don't count. Keybindings come from the session's TUI keymap, user remaps included; sessions without a TUI (print, RPC, ACP, SDK) use omp's defaults.

It throws while extensions are loading, so call it from a handler (a command, `session_start`), e.g. to validate a chord the user picks; the factory then registers it on the next start.

### Provider registration

Provider `models` entries and rows returned by `fetchDynamicModels` accept the same `api`/`kind` pairs as `models.yml` (see [Models](./models.md)): a runner API such as `openai-images` implies its kind, so the model reaches the `image` role and `generate_image` instead of registering as chat. A static `models` entry whose `kind` its api cannot serve fails `registerProvider`; such a `fetchDynamicModels` row is dropped with a logged warning.

```ts
pi.registerProvider("my-gateway", {
	baseUrl: "https://gateway.example.com/v1",
	apiKey: "GATEWAY_API_KEY",
	models: [
		{
			id: "gpt-image-2",
			name: "GPT Image 2",
			api: "openai-images", // kind: "image" implied
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 16384,
		},
	],
});
```

`pi.registerProvider(name, config)` can include an optional `usage` field containing a
`UsageProvider` imported from `@oh-my-pi/pi-ai`. Its `fetchUsage` implementation receives the
normalized credential and returns a normalized `UsageReport`; the result is then handled
by the host's AuthStorage cache, history, and usage displays just like built-in provider
usage.

```ts
pi.registerProvider("my-provider", {
	baseUrl: "https://api.example.com/v1",
	api: "openai-completions",
	usage: {
		id: "my-provider",
		async fetchUsage(params, { fetch }) {
			const response = await fetch("https://api.example.com/usage", {
				headers: { Authorization: `Bearer ${params.credential.apiKey}` },
			});
			if (!response.ok) return null;
			const payload = (await response.json()) as {
				used: number;
				limit: number;
			};
			return {
				provider: "my-provider",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "requests",
						label: "Requests",
						scope: { provider: "my-provider" },
						amount: {
							used: payload.used,
							limit: payload.limit,
							unit: "requests",
						},
					},
				],
			};
		},
	},
});
```

An extension usage provider overrides a built-in provider with the same name for as
long as that extension registration is active. `pi.unregisterProvider(name)` (and
extension source cleanup) removes only that runtime override, restoring the built-in
or configured usage resolver.

Cached usage reports live in the shared `agent.db`, keyed by provider name, the
usage provider's `cacheVersion`, normalized base URL, and credential identity. When overriding a built-in provider, set a `cacheVersion`
distinct from the built-in one so processes without the extension (older sessions,
`--no-extensions` runs, SDK scripts) never serve their reports to yours, or yours to them.

Extension-registered providers (`registerProvider`) can supply `fetchDynamicModels` for runtime model discovery; these fetches are hard-bounded to a 15-second timeout (`RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS` in `model-provider-discovery.ts`) so a hung endpoint cannot stall discovery.

A provider's `apiKey` (a literal key or an environment variable name) normally overrides any stored OAuth or `/login` credential for that provider. When the registration also supplies `oauth`, `apiKey` becomes a fallback instead: the key the user saved with `/login` wins, and `apiKey` is used only when no stored login credential exists. This keeps an unset env-var name from being sent as the literal key. Registering a built-in provider id with both `oauth` and a gateway `apiKey` therefore lets a stored upstream credential take precedence over the gateway key.

Provider login callbacks can request masked entry with
`callbacks.onPrompt({ message: "Consumer key", secret: true })`. Native `/login`
and first-run setup preserve the exact submitted value while hiding it in the
input, retained answers, and input diagnostic previews. Login prompts do not
share undo or kill/yank history. Ordinary prompts remain unmasked.

RPC rejects secret prompts instead of forwarding them as ordinary input. SDK
hosts implementing `onPrompt` must honor `secret` or reject the prompt. Masking
does not provide encryption, memory erasure, or general log redaction.

### Command-backed providers

`registerProvider` also supports providers whose transport is implemented by the
extension itself. The `api` value is an extension-owned string (built-in API
names are reserved), and `streamSimple` returns the canonical
`AssistantMessageEventStream`; it does not need to be an HTTP endpoint:

```ts
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerProvider("local-command", {
		// Required model metadata; the custom stream does not use this URL.
		baseUrl: "https://command-provider.invalid/",
		apiKey: "unused-by-extension",
		api: "local-command-api",
		streamSimple(model, context, options) {
			const stream = new AssistantMessageEventStream();
			// Spawn the command, translate its output, and push canonical OMP events.
			// The implementation owns process cleanup, cancellation, and errors; the
			// helper needs `context` for the conversation and `options` for `signal`,
			// `cwd`, and the stable `sessionId`.
			void runCommandAndPushEvents(stream, model, context, options);
			return stream;
		},
		models: [
			{
				id: "local-command-model",
				name: "Local command",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 16000,
			},
		],
	});
}
```

This pattern is useful for a local CLI, stdio service, or JSONL process. It is
also how a provider rides a plan the vendor only exposes through its CLI: the
child authenticates with its own subscription credentials, where the same model
reached through an API key bills per token even for an account that already pays
for a plan. A command-backed provider should keep its own tool loop inside the
child process and emit only the resulting assistant events if those tools must
remain owned by the child. A complete subprocess adapter should also remove
credentials it must not inherit, honor `options.signal`, use `options.cwd`, map
one stable session id to one child conversation, and convert non-zero exits into
a stream error. `models.yml` remains HTTP/configuration-only; extensions are the
supported escape hatch for non-HTTP transports.

In interactive mode, `input` handlers run before the built-in first-message auto-title check. Extensions that call `await pi.setSessionName(...)` from `input` can set the persisted session name and prevent the default auto-generated title from running for that session.

Also exposed:

- `pi.logger`
- `pi.arktype` (the omptype `type(...)` schema builder)
- `pi.zod` (Zod-compatible builder backed by omptype)
- `pi.typebox` (legacy TypeBox-compatible shim)
- `pi.pi` (package exports)

### Runtime setting overrides

Settings are addressed through typed registry handles (see "Definitions" in [config-usage.md](./config-usage.md#definitions-srcconfigregistryts)); the string-path `settings.get`/`set`/`override` methods were removed in 18.3. Extensions resolve a handle by id with `lookup(id)` (and enumerate them with `all()`) from the `@oh-my-pi/pi-coding-agent/config/registry` subpath, then pass `pi.pi.settings` as the scope:

```ts
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

export default function (pi: ExtensionAPI) {
	const recap = lookup("recap.enabled");
	// Defer to the user: pin a default only when no env var or settings layer configures it.
	if (recap && !recap.isConfigured(pi.pi.settings)) recap.override(pi.pi.settings, false);
}
```

- `override(scope, value)` writes the in-memory runtime layer; it is never persisted and outranks project, global, and `--config` layers. A setting's environment binding normally takes precedence; definitions using `envFallback` instead defer to configured settings. A value the definition rejects throws, e.g. `Invalid value for recap.enabled: "nope" (expected a boolean)`.
- `clearOverride(scope)` releases the override, restoring the persisted/default value.
- `isConfigured(scope)` / `provenance(scope)` tell a user-configured value from the default (`"env" | "runtime" | "overlay" | "project" | "global" | "default"`).
- `get(scope)` reads the effective value; `listen(scope, cb)` observes changes. Writes go through the settings store, so change listeners and live effects fire.
- `lookup` returns `undefined` for an unknown id.

### Message delivery semantics

`pi.sendMessage(message, options)` supports:

- `deliverAs: "steer"` (default while streaming) — steers the current run
- `deliverAs: "followUp"` — queued behind the current run while streaming
- `deliverAs: "nextTurn"` — kept out of the editable pending-message UI; while streaming it waits for the next turn, and when idle without `triggerTurn` it is appended to context/history without starting a turn
- `deliverAs: "aside"` — injected at the next agent step boundary without interrupting the current tool batch, except that it ends a running interruptible `wait` (the wait returns "Wait interrupted by message." and its job keeps running); when idle it normally starts a turn. Plan mode or user-interrupt auto-resume suppression folds it into context instead, unless `triggerTurn` is true: an aside sent with `triggerTurn` that no running turn consumes starts a turn even then, also when the user interrupts after sending it
- `triggerTurn: true` — starts a turn when idle (also honored with `deliverAs: "nextTurn"`: idle prompts immediately; while streaming the queued message schedules an internal continuation)
- `origin: "outside"` — the message relays input from outside the session: a person, or a harness on their behalf (for example a person's turn delivered from a chat or ticket system). Leave it unset for messages the extension makes itself or relays from another agent. It records the input's provenance and changes no behaviour. An omp without the option ignores it

When idle without `triggerTurn`, ordinary `sendMessage` delivery appends the
message without starting a turn. A `display: true` message is rendered
immediately; `"nextTurn"` delivery does not emit that immediate display event.
ACP clients can defer agent-initiated turns, in which case requests that would
start one are retained as hidden next-turn messages.

`pi.sendMessage` returns a promise that resolves once the message is delivered
(queued, appended or folded, and for a turn it starts, once that turn ends).
When a turn it starts cannot go to any model (every candidate cooling past
`retry.maxDelayMs`, the chosen model cannot hold the context, no candidate may
serve, or the `fail-closed` usage reserve policy refuses the turn before it
starts), the promise rejects with a `ModelCooldownError` (`session/model-router`)
whose `stop` carries `code` (`model_cooldown`, `context_overflow` or
`no_route`), `retryable`, `route`, `reason` and, for a cooldown, `retryAtMs`;
the message stays in the session for the next turn. Only the stop of the turn
the send started counts: a stop that ended another run while the send was
prepared (its images normalizing, for example) is not its result. The host
reports a failed send too, so callers that do not await it leave no unhandled
rejection. A send made while startup or `/reload-plugins` discovery runs (from
a `session_start` or `resources_discover` handler) is held until those handlers
return, so a handler can await it: it resolves once accepted, and only the host
reports how it ends.

### Confirmed delivery

An extension that acknowledges a message to its source, or acts once on an entry it wrote, needs to know that the entry is stored. `pi.sendMessageConfirmed` and `pi.appendEntryConfirmed` say so:

```ts
pi.on("session_start", async (_event, ctx) => {
	if (!pi.sendMessageConfirmed || !pi.appendEntryConfirmed) return; // this host confirms nothing
	const binding = ctx.sessionManager.getJournalBinding();
	await pi.appendEntryConfirmed(binding, "com.example.bridge.seen", { id: "42" });
	const { admitted, durable } = pi.sendMessageConfirmed(
		{ customType: "com.example.bridge", content: "Hello", display: true, details: { id: "42" } },
		{ binding, deliverAs: "steer", triggerTurn: true },
	);
	durable.then(
		entry => acknowledge(entry), // the journal durably holds the message
		error => keepAtSource(error), // it was not confirmed
	);
	await admitted; // accepted; never await `durable` in this handler, it settles only after startup
});
```

- Both are `undefined` on a host whose session cannot confirm rows (an in-memory session, a `volatile` store such as `sqlite::memory:` or Redis, whose server answers a write before it has persisted it, or a custom storage module without `syncDurable` or `confirmWrites`), and on every host until its session starts, so test for them in `session_start` or later, not while the extension loads. Once present, a rejection is a failure of the session or its store, or a withdrawal, not a missing feature.
- `binding` names one journal. Take it when you decide to write. A call with the binding of a journal the session has left rejects and stores nothing.
- `durable` says what happened to the message. Esc or another abort, `/new`, a switch, a fork, a branch, a tree move, disposal, or a conflict recovery to a sibling journal takes back a confirmed message that still waits in a queue: it is never shown, and `durable` rejects with an error named `MessageWithdrawnError`, which the host does not report to the user. A message that a turn has already taken stays with that turn. If its row is recorded, with or without a turn, `durable` resolves once the row is durable; if the session discards it, `durable` rejects.
- When a conflict recovery moves the session to a sibling journal, a message that a turn has taken is recorded in the sibling. `durable` then rejects, but only once that row is written, so look for the message with `getEntries()` before you send it again.
- `admitted` resolves once the session has accepted the message into its ordinary queue or turn, or holds it for its startup; it says nothing about a row. The row is recorded once when the turn takes it (or immediately for an idle no-turn card), in the exact order the agent took it.
- A confirmed send made while startup or `/reload-plugins` discovery runs (from a `session_start` or `resources_discover` handler) is held until those handlers return, as `sendMessage` is, and then runs in call order with the other held sends. Await `admitted` in such a handler, and never `durable`: `durable` settles only after the handlers returned, so a handler that awaits it waits on itself until the handler timeout. If startup fails, or the session ends, is interrupted or leaves the journal before the held send runs, `durable` rejects and no row is recorded. `pi.appendEntryConfirmed` is not held, so such a handler can await it.
- While any recorded row of a confirmed message is not yet durable (file and directory `fsync` on file storage, committed write on SQL/indexed storage, plus read-back verification), every acting and summarizing model request of that session waits at one session durability barrier (main loop, side turns, handoff, branch summaries, local and remote compaction, advisors including advisor overflow compaction, and auto-learn capture; confirmed messages also never ride live steering).
- Each sync and read-back attempt has a bounded timeout (`SESSION_LEASE_EXPIRY_MS`) and is retried until the store answers. The waiting request itself has no timeout: while a request waits on a stalled store, the session emits a warning notice naming the kind of store (never credentials, paths, or DSNs), explaining that the user's prompt is kept and will go out once the store answers, and that aborting (Esc) ends the turn. Aborting ends the waiting turn while leaving the recorded row in the journal so the next request still waits for it first. Ending the session ends the waiting request too, and sends nothing.
- Ordinary `sendMessage`, prompts, and sessions with no pending confirmed row return from the barrier synchronously with zero `fsync` calls and zero extra microtasks.

`pi.sendUserMessage(content, { deliverAs })` submits text/images without slash-command
or prompt-template expansion. Omit `deliverAs` to start a prompt when idle;
while streaming, omission queues a steer. Explicit `"steer"` or `"followUp"`
queues the prompt even when idle instead of starting a turn directly. `"aside"`
injects at the next step boundary while a run is live and starts a turn when
idle. The message is recorded with `attribution: "user"` unless you pass
`attribution: "agent"`; use `"agent"` for text the extension generated or relayed
from another agent. `origin: "outside"` works as for `sendMessage`.

`pi.sendUserInput(text, { deliverAs, tag, origin })` runs text as if the user typed it, the way RPC mode runs a `prompt` command, and resolves with how it was handled:

- Extension `input` handlers run first, as for typed input (see "External input interception"), with `source: "extension"`; one that consumes the text, or leaves no text and no images, sends nothing → `{ handled: "command" }`, and text or images it substitutes are what the steps below dispatch.
- `/skill:<name>` is submitted as the user's skill prompt → `{ handled: "skill" }`.
- A built-in slash command with a headless handler (the set RPC and ACP run, e.g. `/jobs`, `/compact`, `/retry`) runs → `{ handled: "command", output?, agentInvoked? }`, where `output` is what it printed and `agentInvoked` is `true` when it started a turn without submitting a message, as `/retry` does; one that returns prompt text submits it → `{ handled: "prompt" }`. It reports through the host's own output and notification hooks, so what it prints also shows where typed output does (the TUI status line, an RPC `command_output` frame, an ACP message), and a rename or model change reaches an RPC or ACP client. In ACP, one sent before the client has been told about the session (from `session_start`, which runs before the `session/new` response) reports nothing to the client: the response and the first session updates carry the title, commands and config, and the output comes back only in the result. It finishes before the call resolves, including a provider-backed one such as `/compact` that RPC runs in the background for a typed `prompt`. A built-in only the interactive terminal runs (e.g. `/new`, `/resume`, `/quit`) sends nothing → `{ handled: "terminal-only" }`.
- Otherwise the text goes through the prompt flow: extension and custom commands run locally → `{ handled: "command" }`; plain text, templates, file slash commands and slash text that names no command (such as `/nosuch` or a path like `/var/log/app.log`) submit a user message, as typing them does → `{ handled: "prompt" }`.
- If withdrawal stops a tagged call from entering a queue, the call returns `{ handled: "withdrawn" }`. This does not erase output a local command already wrote.
- A host that does not wire the action answers `{ handled: "unavailable" }`, and so does the interactive TUI while the session is joined to a collab session as a guest, where extension-initiated turns are host-only; nothing is sent or run.

`deliverAs` picks how a submitted message queues while the agent is streaming (default steer, like Enter); an idle session starts a turn either way. `tag` is recorded on the message the input submits (the user message, or the skill prompt message) and so appears on its `message_start`/`message_end` events and in the session file, letting a bridge match the message to the input it forwarded. `listUserInputBuiltinCommands()` (exported from `extensibility/extensions/send-user-input-handler`) lists the built-ins with a `terminalOnly` flag, for completion. SDK embedders that build their own `ExtensionActions` can wire the optional `sendUserInput` action with `sendSessionUserInput(session, text, options, host)` from the same module, where `host` is the `SlashCommandHost` (`slash-commands/types`) their own built-in dispatch uses; without one, a built-in's output only returns to the extension.

`origin: "outside"` marks the text as a person's own input that the extension relays, such as a bridge's typed Send. The prompt or skill the text submits, a relayed `/compact` or `/handoff`, and the prompt a built-in submits carry it; other built-ins read no origin. Leave it unset for input the extension makes itself.

Tagged input waiting in the queue is never handed back as editable text, since the editor and RPC clients carry only text and the tag would be lost. It still shows as a queue chip, but Alt+Up steps over it and RPC `remove_queued_message` does not match it, so it stays queued and is delivered with its tag. When the person interrupts (Esc, or RPC `abort_and_restore_queue`), the abort records it in the transcript without starting a turn, tag included, so the bridge can still match it.

Payloads passed to `pi.sendMessage` are normalized before delivery
(`normalizeCustomMessagePayload` in `packages/tui/src/chat/messages.ts`,
re-exported by `session/messages.ts`): non-object payloads are coerced to string
content under the default custom type, missing `customType`/`attribution` fields
are defaulted, and invalid content collapses to an empty string.

## 2) Handler context (`ExtensionContext`)

Handlers and tool `execute` receive `ctx` with:

- `ui`
- `mode`: `"tui" | "rpc" | "json" | "print"`; ACP uses `"rpc"`. Check `"tui"` before using terminal-only components
- `hasUI`: whether this runner has a non-no-op UI context, not whether every UI method is supported
- `cwd`
- `sessionManager` (read-only)
- `modelRegistry`, `model`
- `models` (model query and failure record — see below)
- `localProtocolOptions` (optional calling-session `local://` root mapping for external tool bridges)
- `getContextUsage()`
- `getAsyncJobSnapshot()` returns the current session's read-only async-job snapshot, or `null` when no session owns the context
- `backgroundToolCall(toolCallId)` moves an eligible running shell or Python call in the current session to its existing background job. It returns the job ID when promotion succeeds and `undefined` when the call is unavailable.
- `compact(instructionsOrOptions?)`: accepts summary focus text or `CompactOptions`, including one-off `mode: "soft" | "remote" | "snapcompact"`, `onComplete`, `onError`, `suppressContinuation`, and `origin`. Pass `origin: "outside"` only when the compaction relays a person's request. An extension's own compaction leaves it unset
- `isIdle()`, `hasPendingMessages()`, `abort()`
- `withdrawQueued(tags, options?)` (optional): synchronously removes matching tagged input and its hidden companions from queues. It returns `{ withdrawn, taken }`. Each removed input includes its tag, queue, state, message, and companions (`admitting` entries have no message).
   - `taken` lists matching tags held by a run but not withdrawn. To also withdraw eligible input that a run took from a queue, pass `{ forInterrupt: true }` and call `ctx.abort()` in the same synchronous turn.
   - Live steering is `dequeued` if withdrawn before the socket sends it. Once sent, its tag is in `taken` with either option, even before the provider acknowledges it. An abort handles it as usual.
   - An input that starts its own run, such as a prompt to an idle session or an opening aside wake, is never withdrawn. Its tag is in `taken` with either option until the run begins emitting the input's message events or ends. An abort stops that run as usual.
   - Withdrawal does not delete transcript entries or record the withdrawn input. It may append model and effort entries to restore the requested model of an auto-prewalk switch that a dequeued input caused; the serving route follows it between runs, as for any selection. That rollback restores the model's inherited prompt-cache key unless a later selection took ownership.
   - Withdrawal prevents further preparation requests for the withdrawn input. It does not undo a request or local command that already started, or authorize model agents. No input, withdrawn or not, ends a model-call hold or a route's cooldown. Prompt text that enters a queue after an input hook or a local command can also be withdrawn.
   - If a tagged skill starts reading its file while idle, it can be withdrawn during the read when another run is active or preparing. A pending local command or a canceled setup does not count as a run.
   - Withdrawal leaves no new attachment file under `local://`. A file another input already published stays. If a prepared attachment cannot be published, the host prepares the request again without its description and link before it records the input. The input remains withdrawable and its surviving files stay private during that preparation. The transcript also omits the failed attachment.
- `shutdown()`
- `resolvePlanReview(reviewId, choice, input?)`: answer the open interactive plan review; returns `false` when the review or choice is unavailable, `refine` requires non-empty `input.feedback`, and on approvals (`execute`, `compact`, `keep`) `input.role` may name a tier from the event's `tiers` to pick the execution model (an unknown role, or a `role` on any other choice, returns `false`). Pass `input.origin: "outside"` only when the answer relays a person's pick. An extension's own answer leaves it unset
- `getPendingPlanReview()`: the open interactive plan review still awaiting an answer, in the `plan_review_requested` shape, or `undefined`; use it to answer a review that opened before the extension loaded or reconnected
- `openPlanReview()`: open the interactive plan review on the newest plan file, like `/plan-review`; resolves `true` once a review awaits an answer, without waiting for a choice. An already-open review is kept rather than replaced. Unlike `/plan-review` it never aborts work: it resolves `false`, silently, while the agent is streaming or compacting, when plan mode is inactive, or when no non-empty plan file exists
- `sessionModes` (interactive TUI sessions only; `undefined` in print, JSON, RPC, ACP, and subagents): direct control of the built-in plan, vibe, goal, and loop modes without slash commands or dialogs. `getState()` returns a detached snapshot (`plan`/`goal`: `inactive | active | paused`, `vibe`: `inactive | active`, `loop`: `inactive | active | paused`, plus the plan file and goal objective/budget), so an extension that loaded late can read the current state. `set(request)` runs one explicit transition: `{ mode: "plan" | "vibe", action: "enter" | "exit" }`, `{ mode: "goal", action: "enter", objective, tokenBudget? }`, `{ mode: "goal", action: "pause" | "resume" | "drop" }`, `{ mode: "loop", action: "enter", prompt?, limit?, condition? }`, or `{ mode: "loop", action: "exit" }`. Requesting a state that already holds returns `{ ok: true, changed: false }`. Refusals return `{ ok: false, code, message, state }` with `code` `busy` (a turn, compaction, or another mode transition is running; the session is still restoring its saved modes, as during `session_start` or a session switch; or a completed goal is still being torn down), `conflict` (another mode blocks it, as with the slash commands), `disabled` (`extensionHandlers.modeControl` off, or `plan.enabled` / `goal.enabled` off), or `invalid_request`. No transition submits a prompt — send one separately; goal continuation and loop repetition start once the next turn ends. Loop `prompt` is the text repeated after each turn (without it, the user's next typed prompt); on an active loop it replaces that text, and `enter` on a paused loop resumes it. Plan `exit` leaves plan mode fully, restoring tools and model, without approving the plan or deleting its draft. Setting `extensionHandlers.modeControl: false` refuses every `set()` while `getState()` and `mode_changed` keep working.

   ```ts
   pi.registerCommand("mission", {
   	handler: async (args, ctx) => {
   		const entered = await ctx.sessionModes?.set({ mode: "plan", action: "enter" });
   		if (!entered?.ok) return ctx.ui.notify(entered?.message ?? "Mode control needs the TUI", "warning");
   		pi.sendUserMessage(args);
   	},
   });
   ```

- `getSystemPrompt()`
- `isProjectTrusted()` — always `true`; OMP does not ask for per-directory trust before loading project inputs
- `agent` — the agent this session runs: `{ kind: "main" | "sub", id, name, depth, parentId? }`. Factories are rebound to every subagent session (task tool, eval `agent()`, `/tan` clones), so a handler can check `ctx.agent.kind === "sub"` or the lowercased agent definition `name` (for example `"explore"`) to act only in subagents. Use `kind`, not `depth`: `depth` counts `task` nesting only, so `/tan` clones are subagents at depth 0 and report `name: "sub"`. An advisor's own tool calls reach the session's `tool_call`/`tool_result` handlers with `{ kind: "sub", id: "advisor", name: "advisor", depth: 0, parentId }`, so `kind === "main"` also excludes advisor activity
- `runEphemeralTurn(...)` (optional; see below)
- `startLive(...)` (optional; interactive mode only; see below)
- `memory` (optional structured memory runtime — status/search/save across the configured backend)
- `annotations`: `/annotate` as an API, for boards and remote clients. `submit({ source, notes, deliver?, review?, focus? })` builds the feedback `/annotate` would and delivers it without any UI; `open({ source, deliver?, focus? })` mounts the annotation overlay on the source and resolves with the operator's notes (`undefined` when dismissed; `mode === "tui"` only). Text sources are `{ kind: "text", text, label? }`, `{ kind: "file", path }` (resolved against the live session cwd), or `{ kind: "last" }`; diff sources are `{ kind: "diff", diff, label? }`, `{ kind: "uncommitted" }`, or `{ kind: "pr", ref }` (`ref` is a GitHub PR or GitLab MR URL, `pr://owner/repo/N`, or `mr://<host>/<group>/<project>/N/diff`). `review`/`focus` apply to diff sources only (a type error on text sources). Text notes are `{ note, line?, quote? }` (1-based; whole-source when omitted, and the quoted line is filled in); diff notes are `{ path, note, line?, side?, occurrence?, rawLine? }` (`side` defaults to `"new"`; `rawLine` is the diff row including its `+`/`-`/space prefix). Notes that do not match their source reject rather than being dropped. `text` and `diff` sources are frozen snapshots of what you pass; `file`, `last`, `uncommitted`, and `pr` are re-read at call time and line numbers are matched against the current content, so pass `quote`/`rawLine` to reject a note (naming it) when that content drifted. `deliver` defaults to `"auto"`: pasteable notes go into the composer when the interactive TUI editor is available and are sent otherwise; an LLM review request (`review: true` on a diff) is always sent. Sending uses `pi.sendUserMessage` and queues as a follow-up while the agent is streaming. `"paste"`/`"send"` force a channel and `"none"` only returns `text`. The result is discriminated by `kind`: `"text"` carries `TextReviewAnnotation[]` and, after `open`, `editedText` when the operator replaced the source in the external editor (the feedback then refers to that text); `"diff"` carries `CodeReviewAnnotation[]` and `review` (whether `text` is an LLM review request). Both carry the rendered `text` and the `delivered` channel.
  Explicit paste requires `ctx.ui.supportsEditor === true`: the TUI and non-headless RPC expose composers; ACP and no-op UI contexts do not. Supplied diffs used for LLM review reject above 50,000 characters or 20 reviewable files before delivery, and `open` rejects such a patch before mounting the overlay; split larger patches into smaller requests. Notes-only submissions do not have this review-prompt bound.
- `setInterval(fn, ms, ...args)` / `setTimeout(fn, ms, ...args)` / `clearTimer(timer)` — managed timers (see below)

### Ephemeral side turns (`ctx.runEphemeralTurn`)

Run the same side-turn pipeline as `/btw` using the current model and conversational context. The question and response are not appended to session history, and the request can run while the main turn is active. The snapshot may include in-flight assistant text.

```ts
if (!ctx.runEphemeralTurn) {
	throw new Error("This host does not support ephemeral turns");
}
await requireConsultationConsent(remoteCaller);
await auditConsultationRequest(remoteCaller, remoteQuestion);
const { replyText } = await ctx.runEphemeralTurn({
	promptText: remoteQuestion,
	tools: false,
	maxTokens: 4096,
	maxContextBytes: 1_048_576,
	onTextDelta: delta => sendRemoteChunk(delta),
	signal: requestAbortController.signal,
});
```

For example, a Synadia/NATS bridge can answer another agent's question from the local context and stream the response back without injecting a live user message. **A side turn sends the current conversation snapshot to the configured model provider and returns its answer to the calling extension.** Bridge extensions must obtain user consent where appropriate, authenticate and authorize callers, and audit every remote request before using this API. Agent-to-agent consultation extensions can set `maxTokens` and a serialized, post-transform `maxContextBytes` cap (measured after secret obfuscation) before inference. Transports that omit or overwrite caller output-token limits, including Codex Responses, Cursor, GitLab Duo Workflow, Ollama Cloud discovery models, and Antigravity, reject `maxTokens` before inference instead of silently starting an uncapped request. Antigravity rejects requested caps conservatively across its transport because effort routing can select wire profiles with fixed output limits. A requested cap disables optional budget thinking, since those transports may otherwise raise the wire limit to fit a thinking budget; models that require budget thinking reject the cap. `tools: false` also rejects before inference on Cursor, whose transport exposes native tools independently of the supplied tool catalog. Both caps must be positive safe integers. Omit `maxTokens` only when an uncapped turn is acceptable, or choose an API that supports output limits. The extension owns transport, access controls, request limits, and cancellation (including shutdown); this API adds no network dependency. `onTextDelta` may return a promise: delivery is awaited in order, including the final flush, and a delivery error rejects the side turn and aborts the provider request instead of leaving it streaming.

Hooks may start a side turn, including from delayed callbacks. Only `context`, `before_provider_request`, and `after_provider_response` hooks reached _within_ a running side turn reject a nested `runEphemeralTurn` call, which bounds recursion; the caller's `onTextDelta` runs outside that guard. Side turns inherit the active event-handler signal (only while that handler is still running) and, for registered tools, the tool invocation’s abort signal. An explicit `options.signal` is combined with those signals; it does not replace them. `maxContextBytes` is checked before `before_provider_request` hooks run; a hook that replaces the payload is not re-measured.

Tool calls are always discarded rather than executed. Pass `tools: false` to remove tool definitions after context transforms and set `toolChoice: "none"` at the provider boundary. Omitting it preserves `/btw`'s tool catalog for prompt-cache reuse; disabling it may reduce cache hits. With the catalog kept, an Anthropic Messages side turn takes no tool call as a main-loop turn that takes none does: it sends no `tool_choice`, as the main requests do, unless the request as sent declares a tool the provider runs itself, which it then sends `tool_choice: none` to keep from running. Bedrock Converse rejects tool opt-out if the transformed history still contains tool calls or results. Existing context/provider hooks still run. It is not a sandbox or a guarantee that arbitrary extension hooks have no side effects. Model inference consumes the configured provider's resources. `dedupeReply` defaults to `true`, collapses runs of more than three identical lines, and caps the returned reply at 4 KiB. Set it to `false` to disable those transformations; `replyText` is still trimmed. Callers should use `replyText` for the final result.

Use `history` only for detached prior side-turn messages; it is cloned with `structuredClone`, so pass cloneable message data. A `conversationKey` keeps related side turns on one provider lineage. Rotate it after cancellation or failure before retrying. A side turn also rejects with a retryable error if its session, exact model instance or requested model changes before dispatch; callers should retry from a new current-context snapshot rather than reuse the old one. `servingRouteOnly: true` sends only on the route serving the session, whose prompt cache the caller judged: when the router chooses another route for the turn, it rejects before anything is built.

A keyed side turn (one with a `conversationKey`) tells the model of an instruction text that changed after the session's system prompt was built (a context or rule file, or the skill list) with a hidden notice before its prompt. A later turn of the same conversation replays each earlier turn's notices before that turn, so its request starts with the bytes of the earlier requests and reads their cached prefix; a new notice goes after the replayed history. The turns keep these notices by `topicId` when you pass one (for `/btw`, the topic's record id), else by `conversationKey`, so pass a `topicId` that stays the same when you rotate the key after a failure. The result of a keyed side turn carries `notices`: each notice as it was sent, with the turn it came before (`0` for the first question), and the prompt digest and main conversation it was computed against. The session keeps them in memory only. To keep the places in a later process, save them with your conversation and pass them back as the `notices` option of its next turn; a session that already holds notices of that topic uses its own. A turn replays saved notices only when the system prompt digest, the number of main-conversation messages and the id of the newest main-conversation entry are still the ones they were computed against; otherwise it tells what is due after the replayed history.

### Live voice on your own peer (`ctx.startLive`)

Start a `/live` session whose audio runs on a WebRTC peer the extension owns, for example a browser on a phone, instead of the host's microphone and speakers. omp keeps everything else: Codex signaling with the session's OpenAI Codex sign-in, the bundled live prompt, delegations into this session as ordinary turns, and transcripts. The TUI shows its live visualizer, and `/live` or the stop key ends the call.

```ts
if (!ctx.startLive) throw new Error("This host does not run live sessions");
const live = await ctx.startLive({
	sdpOffer, // from the peer: one sendrecv Opus audio track plus an "oai-events" data channel
	onPhase: phase => relay({ phase }), // "muted": silence the peer's microphone track
	onTranscript: t => relay({ transcript: t }),
	onEnd: error => relay({ end: error?.message ?? null }),
});
await peer.setRemoteDescription({ type: "answer", sdp: live.sdpAnswer });
// later: await live.stop();
```

The promise resolves once the call is signaled and its control socket is open; apply `sdpAnswer` right away. It rejects without a non-empty `sdpOffer` and while another live session is active. `voice` and `instructions` work as for RPC `live_start`. The peer does its own echo cancellation and mute: the TUI mute key only moves the phase to `muted`, so silence the peer's microphone track while that phase lasts. omp reports no audio levels and no `speaking` phase for these calls. `onEnd` is called exactly once, including when the call fails to start (before the promise rejects). Observer callbacks that throw are logged and do not end the call.

omp has no media peer for these calls, so it cannot tell when yours goes away. Call `live.stop()` when the peer disconnects (`connectionstatechange` to `failed` or `closed`, or your relay socket closing); otherwise the call stays open and the TUI keeps the live visualizer up.

Whoever holds the peer steers this session by voice, including delegated work that runs tools, so authenticate the page or relay that hands you the offer.

### Background work (`ctx.setInterval` / `ctx.setTimeout`)

Extensions run **in-process with no isolation**. A raw `setInterval`/`setTimeout`/detached-promise callback that throws runs outside the handler-dispatch try/catch, surfaces as a process-level `uncaughtException`, and the global postmortem handler treats it as fatal — **the whole session is torn down**, not just the offending extension.

Use `ctx.setInterval` / `ctx.setTimeout` for any periodic or deferred background work. They mirror the platform signatures but:

- run the callback with the same isolation as handler dispatch — a synchronous throw or a rejected promise is logged and reported through the extension error channel, and the session keeps running;
- return a handle you can pass to `ctx.clearTimer(handle)`;
- are `unref`'d (never keep the process alive on their own) and are cleared automatically on `session_shutdown`.

```ts
pi.on("session_start", async (_event, ctx) => {
	const timer = ctx.setInterval(() => {
		// A throw here is contained — it will not crash the session.
		ctx.ui.notify("tick", "info");
	}, 60_000);
	// Optional: clear it yourself; otherwise it is cleared on shutdown.
	pi.on("session_shutdown", () => ctx.clearTimer(timer));
});
```

If you use raw `setInterval`/`setTimeout` or detached promises instead, you own the isolation: wrap the callback body in your own `try/catch` (an unhandled throw will take down the session) and clear the timer on `session_shutdown`.

### Model selection (`ctx.models`)

`ctx.models` picks and compares models the same way core does. Its one write, `recordFailure`, records a failure with the session's router and makes no switch:

- `list()` — authenticated models available this session.
- `current()` — the route serving the session now (read lazily, so it reflects `/model` switches). It is the requested model unless that model is cooling, when it is the model of the chain that serves meanwhile. `ctx.model` reads the same route.
- `resolve(spec)` — a model string (`provider/id`, bare id) or role alias (`@slow`, a configured role) → `Model`, honoring the same settings-backed aliases and match preferences as `--model`. Returns `undefined` when nothing matches.
- `family(model)` — an opaque lineage token for "same family?" checks (Claude point releases share a token; Claude and GPT differ). Compare it; don't persist it (the vocabulary tracks new releases).
- `recordFailure(model, { reason, untilMs? })` — records a failure of `model` that Oh My Pi did not classify itself, for example a content filter that ended a reply after it sent text. It makes no switch: the model's route (`provider/id` with its `@upstream`) cools until `untilMs`, else for the backoff `reason` reads as (5 minutes when it names no known limit), and a longer cooldown the route already has stands. The session's next run serves on the next model of its chain that is not cooling, and on its own model again once the cooldown ends. The record is the session's: its subagents share it and its transcript keeps it. Returns the cooldown's end (epoch ms).
- `cooldownUntil(model)` — when the cooldown of `model` ends (epoch ms), or `undefined` while none runs: the cooldown its route has. No run sends a request to `model` before then. A walk-only cooldown (a usage limit of a model that has no other candidate) is not one: a session that asks for the model still sends to it.

```ts
// Pick a model from a different family than the current one (e.g. a cross-family reviewer).
const current = ctx.models.current();
const contrasting = ctx.models.list().find(m => current && ctx.models.family(m) !== ctx.models.family(current));

// A reply the extension's own filter rejected: cool that model for ten minutes; the next run serves elsewhere.
if (current)
	ctx.models.recordFailure(current, { reason: "reply rejected by the content filter", untilMs: Date.now() + 600_000 });
```

## 3) Command context (`ExtensionCommandContext`)

Command handlers additionally get:

- `waitForIdle()`
- `newSession(...)`
- `switchSession(...)`
- `branch(entryId)`
- `navigateTree(targetId, { summarize })`
- `reload()`

Use command context for session-control flows; these methods are intentionally separated from general event handlers.

## Event surface (current names and behavior)

Canonical event unions and payload types are in `types.ts`.

### Session lifecycle

- `session_start`
- `session_before_switch` / `session_switch`
- `session_before_branch` / `session_branch`
- `session_before_compact` / `session.compacting` / `session_compact`
- `session_before_tree` / `session_tree`
- `session_shutdown`

In the interactive TUI, an extension whose factory registers no providers,
shortcuts, composer shapes, file fallbacks, message or assistant reply renderers,
link schemes, or `resources_discover` handler is loaded after the composer
accepts input, once a previous launch has recorded that about its current
source. A `resources_discover` handler keeps an
extension eager because the startup pass folds its skill, prompt, and theme
directories into the session before the first prompt. Its `session_start` still
runs (it is delivered when the extension
binds), and the first submitted message and every model turn wait until it is
loaded, so its tools, commands, and `input`/`before_agent_start` hooks apply from
the first request. Events emitted before it binds are not replayed. Resumed
sessions, `--tools`, and launches with flags omp does not recognize load every
extension before the session starts.

`session.compacting` receives `{ sessionId, messages }` and can return
`{ context?: string[]; prompt?: string; preserveData?: Record<string, unknown> }`
to customize summary context, the summarizer prompt, and stored compaction data.
It is skipped when `session_before_compact` already supplied a replacement
compaction result.

Cancelable pre-events:

- `session_before_switch` → `{ cancel?: boolean }`
- `session_before_branch` → `{ cancel?: boolean; skipConversationRestore?: boolean }`
- `session_before_compact` → `{ cancel?: boolean; compaction?: CompactionResult }`
- `session_before_tree` → `{ cancel?: boolean; summary?: { summary: string; details?: unknown } }`

`session_before_branch` and `session_branch` carry `reason`, which decides what `session_before_branch.entryId` means. For `"branch"` (`branch(entryId)`, `/branch`) it is the user message being rewound: it and everything after it are dropped. For `"fork"` (`AgentSession.fork(entryId)`, RPC `fork` with an `entryId`) and `"btw"` (`/btw` promotion) it is the last entry kept in the new session under its own id: never a label, which the new session re-creates under a new id, but the newest entry before it.

### Prompt and turn lifecycle

- `input`
- `before_agent_start`
- `before_provider_request` — receives `{ payload }`; return the replacement payload itself (not `{ payload }`). Handlers chain. Provider transports must invoke `onPayload`; `devin-agent` does not.
- `after_provider_response` — notification before response-body consumption: `{ status, headers, requestId?, metadata? }`. Provider request/response handlers receive the model used for that request in `ctx.model`.
- `context` — receives conversation messages and may return `{ messages }`; replacements chain without rewriting persisted history. For prompt caching, a message a handler inserts or changes is per-call (no cache breakpoint goes on it; Anthropic anchors one on the message before it), while messages the handlers leave untouched, a tool-call reply included, stay history. A main request that sends an inserted or changed message with the bytes the session's previous main request had at the same position (a fixed note after the compaction summary) sends it as history. Side requests (compaction, `runEphemeralTurn`, handoff) keep every inserted or changed message per-call.
- `agent_start` / `agent_end` — agent loop lifecycle notification; `agent_end` remains notification-only
- `session_stop` — awaited once before the final `agent_end` when a main-session turn ends without continuing. It does not run for task sessions or for turns ended by `AgentSession.abort()`, session disposal, or a session transition. A turn that waits for background work gets its stop pass when that work ends without resuming the turn. When the host must stop (for example, after a successful yield, a final tool call, blocked compaction, or failed maintenance), every handler runs, but neither `continue` nor `block` can restart the turn. When continuation is allowed, advisory `{ continue: true, additionalContext }` requests are capped at 8. Explicit `{ decision: "block", reason }` responses take precedence and do not count toward the cap. They remain blocking until the hook allows completion or the operator interrupts. A `block` without a reason uses a diagnostic continuation.
- `cache_warming_decision` — fired before each prompt-cache warming refresh with the warmer's economics (`warmCost`, `missCost`, `continuationProbability`, `action`). Return `{ action: "warm" | "stop" }` to override; the last handler returning an action wins, handler failures or answers slower than 2 seconds leave the warmer's decision standing, and a `"stop"` override ends warming until the next real request. Only the main agent loop warms; task/subagent sessions never fire this. The refresh itself replays the real request through the same provider path, so `before_provider_request` and `after_provider_response` fire for it too; a replacement payload must stay byte-identical to the real one for the refresh to hit the cache.
- `turn_start` / `turn_end`
- `assistant_message` — awaited once per finalized assistant message before agent context, persistence, `message_end`, or tool dispatch. Return `{ content }` to replace text for history, persistence, `message_end` consumers, and the next provider request; handlers chain. Text already delivered through streaming updates (`message_update`, ACP/RPC chunks) is not retracted, so clients that render from the stream may keep showing the original text. Text blocks must retain their count, order, and positions; only their text may change. All non-text blocks and other block metadata must remain unchanged. Unchanged text retains its original `textSignature` (even if the handler drops or changes it); edited text loses its signature so provider replay state is never reused for different text. Invalid replacements and handler errors are reported and skipped. If aborted while a handler is pending, completed rewrites so far are retained and remaining handlers are skipped.
- `message_start` / `message_update` / `message_end` — lifecycle notifications; `message_end` receives a detached snapshot, so in-place changes cannot rewrite agent or provider context

```ts
pi.on("assistant_message", event => ({
	content: event.message.content.map(block =>
		block.type === "text" ? { ...block, text: block.text.replaceAll("teh", "the") } : block,
	),
}));
```

`before_agent_start` prepares policy for an ordinary prompt and for each steering or follow-up batch containing user work when that batch is actually dequeued (`reason: "prompt"`). It is not an enqueue notification: a live batch can fire it without another `agent_start`. Queue peeks, provider retries, tool-only iterations, and synthetic-only queued continuations of a prepared run do not fire it. Explicit synthetic prompts retain their ordinary prompt lifecycle. Reviving a parked subagent (for a wake, a message, or just to focus it) fires it once after `session_start` with `reason: "revive"`, an empty `prompt`, and its result discarded, so an extension can register again what it registered at the subagent's first prompt; handlers doing per-prompt work (recall, classification, logging) should return early for `reason: "revive"`, since the revive waits on them. A run that a message starts rather than a prompt fires it with `reason: "wake"` and an empty `prompt`: an agent-attributed custom message sent with `triggerTurn`, an IRC wake, a background result such as an async job's, and a batch of agent messages that starts a run (what a preparation applies ends with the run it prepared, also one that `/compact` or a session switch aborts, with its prompt when that prompt ends before its run starts, and with `/new`, so such a batch never reuses an earlier run's answer). So does a run that goes on with the conversation after the turn that prepared it ended, such as a manual retry or resume while the session is idle, or an `ask` re-answer from `/tree`; a continuation that starts while that turn is still in progress (a to-do reminder, an automatic retry) runs under that turn's answer. Its `systemPrompt` result governs that run as a prompt's does, so every run sends the same policy from its first request; its `message` is ignored, and per-prompt work has no prompt to work on.

For queued batches, `prompt` contains the already-transformed text of every selected user message, joined with two newlines between messages; text blocks within a message are concatenated. `images` contains their already-normalized images in delivery order. Hidden agent-attributed companions are excluded from these event inputs but remain in the delivered batch. Input hooks, commands, templates, and original attachment preprocessing are not rerun.

Handlers chain from the current base system prompt. Their final override governs the next provider request and its continuations until another prompt, user-containing batch, or wake prepares policy. Overrides remain complete replacements, including strings or arrays unrelated to the base; the host never infers or rebases text patches. Returned custom messages are appended once after the original batch; originals retain their order, identity, attribution, and metadata. Host application of results is cancelled if the turn is aborted or the session or queue ownership changes while handlers are pending. An abort also stops the host waiting on a handler that is still pending, and cancels the dialogs and side turns it started; a tool it registered is still activated, bounded by the handler timeout alone.

An extension may set `replaceSystemPromptPrefix: true` with its override to replace the leading policy on a prefix-bound Responses model.
A changed policy starts a full request without the previous response ID or prior-chain opaque reasoning.
An unchanged override keeps the chain, and ordinary handlers that do not opt in keep appending policy notices.

If a returned override's source base changes during preparation (for example, a handler awaits `pi.setActiveTools()`), the host discards that attempt's returned custom messages and staged memory, then repeats policy preparation from the winning base. At most three attempts run per delivery; repeated base changes raise an error without delivering the original input. Queued originals remain queued, and settling the failed turn does not retry them automatically. A new prompt or queued delivery can reopen draining, including synthetic follow-ups and custom messages from extensions or advisors; the pause is not restricted to a user-only retry. Ordinary text is returned through the dropped-prompt callback. Unchanged base content does not trigger a retry, even if a refresh replaces the array. Preparations without an override still use the winning base without rerunning handlers or recall. Ownership is checked again synchronously before publishing results; a late change declines the delivery without committing memory or context.

Handlers must tolerate re-entry: a source-base retry can call the entire `before_agent_start` chain again for the same submission, and a cancelled delivery may be prepared again when resumed. Only the accepted attempt's returned context and staged memory are published; external side effects performed by handlers cannot be rolled back. Input hooks, commands, templates, and original attachment preprocessing are never replayed by these policy retries.

If a later queue drain fails, earlier originals that have not reached the
transcript are restored ahead of newer enqueues. Generated preparation context
is not requeued, and explicitly cleared or replaced queues are not resurrected.

#### External input interception

`input` runs once at submission ingress, before command interpretation, skill or
prompt-template expansion, and queue insertion:

| Submission                                                                  | `source`        |
| --------------------------------------------------------------------------- | --------------- |
| Main-session Enter or Ctrl+Enter                                            | `"interactive"` |
| `prompt`, `steer`, `follow_up`, or `abort_and_prompt` in RPC or RPC UI mode | `"rpc"`         |
| An extension's `pi.sendUserInput(text)`, in any mode                        | `"extension"`   |

Handlers run in extension/registration order. Returned `text` and `images`
replacements feed subsequent handlers; omitted fields preserve the current value,
and `images: []` removes attachments. Replacement text is trimmed before dispatch.
`handled: true` stops the remaining handlers and normal dispatch. Empty text with
no remaining images also stops normal dispatch. Work explicitly scheduled by a
handler through `sendUserMessage` or `sendMessage` is not discarded.

This is an ingress event, not a user-role message event. Queue delivery and replay
do not emit it again. Programmatic `sendUserMessage`/`sendMessage` calls and
synthetic continuations do not automatically emit `input`; `sendUserInput` does, so
a handler that forwards input through it sees that call again with
`source: "extension"`. Main-session Enter's
`.`/`c` continuation shortcuts retain their synthetic path. Focused-subagent
input retains its chat-only routing and does not invoke main-session input hooks.
Print and ACP input are outside this interception contract.

Ctrl+Enter detaches the submitted draft before awaiting native handlers, so
another submission cannot reuse it and ordinary later typing remains a new draft.
Handled/empty input consumes only the detached submission. Dispatch failures
restore its text and attachments alongside any newer draft. This does not make
the established interactive input-handler chain cancellable by Esc.
Builtin submission cleanup also preserves the newer draft, including `/clear`
and `/new`. Commands retain their explicit prefill and session-transition actions.

### Tool lifecycle

- `tool_call` (pre-exec, may block, revise the tool's execution `input`, return passive `additionalContext`, or set a `deadlineMs` for the tool's execution; for model-issued calls it fires at arg-prep time in the agent loop, so a revision is revalidated and seen by concurrency scheduling, execution events, the persisted assistant message, and the approval gate alike; passive context from non-blocking handlers is delivered after the batch's tool results in assistant call order, before the next provider request)
- `tool_result` (post-exec, may patch content/details/isError or return passive `additionalContext`; result context is delivered outside the tool output even when `event.isError` is true, so a failure-specific handler can guide the next model step)
- `tool_execution_start` / `tool_execution_update` / `tool_execution_end` (observability)
- `tool_approval_requested` / `tool_approval_resolved` (observability; emitted by `wrapper.ts` only when a tool requires approval and an approval handler is registered)

`tool_result` is middleware-style: handlers run in extension order and each sees prior modifications. Distinct non-blank `additionalContext` from every handler is preserved in registration order (repeats, compared ignoring surrounding whitespace, are dropped) and delivered before that call's `tool_call` context.

### Plan review lifecycle

- `plan_review_requested` reports an interactive plan review with its `reviewId`, session, title, plan path and content, plus the choices in display order. Choice ids are stable (`execute`, `compact`, `keep`, `refine`, `save`); labels may change, and `keep` carries the current token count. An extension can answer it with `ctx.resolvePlanReview(...)` while the terminal picker stays live; the first answer wins. `save` uses the default file name without opening the path prompt.
- An approval answered by an extension runs on the tier named by `input.role`, or the one currently selected in the overlay's model slider when `role` is omitted; `plan_review_requested` lists the selectable `tiers` (`role`, `provider`, `model`, and `thinkingLevel` when the role pins one; absent when fewer than two resolve). The approval executes the plan as it is at pick time: in-overlay edits if any, otherwise the plan file re-read from disk. That can differ from the reported `planContent`; an extension may write the plan file before answering to execute its own revision.
- Tier order follows the configured role cycle, not the selected tier. The slider initially selects `default` when available; a remote `input.role` updates the displayed tier and commits the answer, preventing later terminal input from changing it.
- `plan_review_resolved` reports how that review closed, with the selected choice id (or `undefined` when dismissed or cancelled by a session switch, a replacement review, or shutdown) and `by: "local" | "extension"`. It fires when the overlay actually closes, after every `plan_review_requested` handler has returned, so `plan_review_requested` handlers should hand off long work (a remote round-trip, a `ctx.ui` dialog) instead of awaiting it.

### Mode lifecycle

- `mode_changed` reports `{ previous, state }` (the `ctx.sessionModes.getState()` shape) after a built-in mode change commits, whatever caused it: `ctx.sessionModes.set()`, a slash command, the goal tool, automatic goal completion, or session restore. A session switch reports once, after it settles, with the destination's restored modes. Goal token/time accounting is not part of the state, so it never fires the event. A handler may call `ctx.sessionModes.set()`; a call made while another transition is still running returns `busy` instead of waiting.

### Subagent lifecycle

- `before_subagent_spawn` → `{ model?: string | string[]; block?: boolean; reason?: string; note?: string }`. Fires in the parent session exactly once per spawned child (`task`, eval `agent()`, workpool workers), at dispatch before the child resolves its model — never during a frontend's validation preflight, so stateful routers (round-robin, quota) advance once per child. The event carries `agent`, `invocationKind`, `modelRole` (the pre-expansion role alias, when any), the expanded `patterns` core would use, and an optional stable `spawnKey`. A returned `model` replaces the spawn's attempt-ordered patterns while keeping the role identity, so the remaining entries become the child's retry fallback chain; handlers run in extension order and the last returned `model` wins, along with its `note`, which the task UI shows as the spawn's routing reason on live, async, and settled rows. `block: true` refuses the spawn with `reason`. Cancelling the spawn releases an awaiting handler (its result is discarded and pending `ctx.ui` dialogs close) instead of holding the spawn until the handler timeout.

### Reliability/runtime signals

- `auto_compaction_start` / `auto_compaction_end`
- `auto_retry_start` / `auto_retry_end`
- `retry_fallback_applied` — `{ from, to, role, reason? }` when auto-retry switches model/provider
- `retry_fallback_succeeded` — `{ model, role }` when a request succeeds on that fallback
- `ttsr_triggered`
- `todo_reminder`
- `goal_updated`
- `credential_disabled`

### Link activation

- `link_activate` — `{ url, scheme }` when the user picks a link whose scheme this extension claimed with [`registerLinkScheme`](#extension-link-schemes), by click or hint tag. Delivered to that extension only, without the handler timeout. `url` is untrusted: the model can write such a link, so validate it like user input.

### MCP notifications

- `mcp_notification` — fired for every JSON-RPC notification received from a connected MCP server, AFTER the manager's own handling of known list/update methods (`notifications/tools/list_changed`, `notifications/resources/list_changed`, `notifications/resources/updated`, `notifications/prompts/list_changed`). Unknown or server-custom methods are also delivered. Payload: `{ server: string; method: string; params: unknown }`. Multiple extensions may subscribe; a handler that throws does not prevent other handlers from firing. Notifications received before any listener attaches are buffered (bounded FIFO, cap 100, drop-oldest) and drained into the first subscriber — so startup-time frames aren't lost even if the extension binds after MCP discovery.

Bridging a push-capable MCP into a session steer:

```ts
pi.on("mcp_notification", event => {
	if (event.server !== "peer-bus") return;
	if (event.method !== "notifications/peer_message") return;
	const params = event.params as { from: string; text: string };
	pi.sendUserMessage(`[from ${params.from}] ${params.text}`, {
		deliverAs: "steer",
		attribution: "agent",
	});
});
```

The runtime handles the JSON-RPC transport and its own list/update refresh first; the handler runs afterwards and can inject a mid-turn steer via `pi.sendMessage` / `pi.sendUserMessage`.

### User command interception

- `user_bash` (override with `{ result }`)
- `user_python` (override with `{ result }`)

### `resources_discover`

Fired once per session, after `session_start`, and again on `/reload-plugins`, on `/move` or any other working-directory change, when a plugin is enabled or disabled, when the configured extension sources change, and when skill or command discovery settings change. Payload: `{ cwd: string; reason: "startup" | "reload" }`. A handler may return `{ skillPaths?: string[]; promptPaths?: string[]; themePaths?: string[] }`; only `skillPaths` currently has a consumer (`promptPaths`/`themePaths` are collected but not yet acted on). Other skill rescans (`manage_skill`, `/skills install`/`update`) reuse the directories the last round returned without firing the event.

A turn that a `session_start` or `resources_discover` handler starts with `sendMessage`/`sendUserMessage` waits until the returned skill directories are in the system prompt, so it sees the same skills as a prompt issued after startup or after the reload. In the TUI it also waits until the session is on screen and accepting input. Only print mode and task subagents wait for that turn to end before their first prompt. Elsewhere startup and reload return at once and the turn runs like any other turn: the TUI and RPC render it live and can steer or abort it, and ACP handles it like any turn the client did not prompt (a `session/prompt` during it is answered with `session_busy`).

Returned `skillPaths` join skill discovery as an explicitly configured source, scanned the same way as `skills.customDirectories`: `ignoredSkills`/`includeSkills` are honored, entries are deduplicated by real path, and a name collision with a `skills.customDirectories` entry loses to the user's custom directory (extension-contributed directories are the lower-priority configured source).

```ts
pi.on("resources_discover", event => {
	return { skillPaths: [path.join(myExtensionDir, "skills")] };
});
```

## Tool authoring details

`registerTool` uses `ToolDefinition` from `types.ts`. Its `parameters` field accepts omptype schemas; the injected TypeBox compatibility shim remains available for legacy extensions.

Prefer registration in the factory, but tools discovered later (for example in
`session_start`) are also mounted into the live registry. Registrations made
inside a dispatched event handler are flushed before that handler completes;
`await pi.setActiveTools(...)` also waits for pending registration. Restricted
children do not admit extension tools, including late registrations. Host-RPC
and SDK custom tools retain precedence over conflicting extension tools.

Current `execute` signature:

```ts
execute(
	toolCallId,
	params,
	signal,
	onUpdate,
	ctx,
): Promise<AgentToolResult>
```

### Adding passive context after a tool call

A `tool_call` handler can return `additionalContext` without changing the tool result:

```ts
pi.on("tool_call", async event => {
	if (event.toolName === "search") {
		return { additionalContext: "Use this result before searching again." };
	}
});
```

`additionalContext` carries trusted handler-authored instructions for the next provider request. The
host emits them after the tool results with developer/system priority where the selected transport
supports it. Repeats (compared ignoring surrounding whitespace) are dropped at two levels: a handler value
identical to an earlier handler's on the same call, and a call's joined context identical to an earlier
call's in the same batch. Raw tool output and other untrusted data must stay in the ordinary tool result.

Distinct non-empty context from every non-blocking handler is preserved in registration order. OMP waits
until the tool batch settles, then emits the context after the corresponding tool results in
assistant tool-call order and before the next provider request. Handler context is delivered only when
the call actually runs and returns a non-error result: if the call is blocked by this or a later
handler, denied at the approval prompt, skipped by an interrupt, or fails, its collected context is
discarded.

Registered tools can add context during execution through
`ctx.addAdditionalContext?.("...")`. Context a tool adds itself is kept even when the tool then
returns an error. Within one call, the tool's own context (including tools reached through nested
`xd://` dispatch) comes before `tool_call` handler context.
Calls Cursor executes on its exec channel deliver context after their buffered results, on the next
provider request.

### Bounding a tool call's execution time

A `tool_call` handler can return `deadlineMs` to end a call that runs too long:

```ts
pi.on("tool_call", async () => ({ deadlineMs: 15 * 60_000 }));
```

`deadlineMs` is a positive, finite number of milliseconds; any other value is ignored. When several
handlers set it, the smallest applies. When no handler sets it, a call runs as long as its tool takes.

The clock starts when the tool starts executing: time the call waits behind other calls of its batch
does not count, and the clock stops while the approval gate waits for a person. When the deadline
passes, OMP aborts the call's signal and stops waiting for the tool, also when the tool ignores the
signal. The call ends with one error result that names the deadline, and whatever the tool returns or
streams after that is dropped. For a model-issued call the agent loop also drops the passive context
the tool reports after the deadline, then makes the next model request. For a call the loop does not
dispatch (a nested `xd://` device call, a Cursor exec-channel call), the tool wrapper enforces the
deadline and the enclosing call receives the error.

The tool may still be running when its deadline passes: the abort is a request, and a tool that
ignores it keeps its side effects. A JavaScript timer also cannot interrupt synchronous code that
blocks the event loop.

### Delegating to a native built-in (`ctx.invokeTool`)

A tool that re-registers a built-in name (e.g. wrapping `write` to add logging or a policy check) can
run the original instead of reimplementing it. When your registered tool shadows a built-in, the `ctx`
passed to `execute` carries:

```ts
ctx.invokeTool?<TDetails>(
  params: Record<string, unknown>,
  options?: { signal?: AbortSignal; onUpdate?: AgentToolUpdateCallback },
): Promise<AgentToolResult<TDetails>>
```

It runs the **native** built-in of the same name as your tool (delegation is same-tool only, so it
cannot reach an arbitrary target or escalate past the approval already granted for this call) and
returns its result, including the native tool's own side effects and internal bookkeeping.
By default it inherits the outer call's abort signal, progress callback, and tool/provider
metadata; explicit `signal` / `onUpdate` options override those channels. It is
present only when a native built-in of that name exists — `ctx.invokeTool` is `undefined` for a
net-new tool that shadows no built-in. The native call is not re-gated, since it is the same tool you
are already approved as, and delegation depth is guarded against accidental self-recursion.

Template:

```ts
const z = pi.zod;

pi.registerTool({
	name: "my_tool",
	label: "My Tool",
	description: "...",
	parameters: z.object({}),
	hidden: false,
	defaultInactive: false,
	deferrable: false,
	async execute(_id, _params, signal, onUpdate, ctx) {
		if (signal?.aborted) {
			return { content: [{ type: "text", text: "Cancelled" }] };
		}
		onUpdate?.({ content: [{ type: "text", text: "Working..." }] });
		return { content: [{ type: "text", text: "Done" }], details: {} };
	},
	onSession(event, ctx) {
		// reason: start|switch|branch|tree|shutdown
	},
	renderCall(args, options, theme) {
		// optional TUI render
	},
	renderResult(result, options, theme, args) {
		// optional TUI render
	},
});
```

`renderCall`'s `options` argument also answers the `Theme` API, so tool renderers ported from upstream pi — declared `renderCall(args, theme, context)` — style correctly without being rewritten.

`tool_call`/`tool_result` intercept registry tools in `sdk.ts`, including built-ins
and extension/custom tools; an approval-policy denial can short-circuit before
`tool_call`, and blocked/denied calls do not execute or emit a normal post-execution result hook.

Additional `ToolDefinition` fields include:

- `hidden`, `defaultInactive`: opt out of automatic activation unless explicitly requested.
- `loadMode`: `"discoverable"` for new tool names by default; known essential built-in names retain `"essential"` when re-registered without an explicit mode (see `tools/essential-tools.ts`). Explicit modes win.
- `deferrable`, `readsSkillUris`, `strict`.
- `approval`: defaults to `"exec"`; accepts a tier, a decision object, or a function of the arguments.
- `mcpServerName`, `mcpToolName`, `legacyName`, `sourcePath`: discovery, approval, and provenance metadata.
- `shellEnv`: environment values for the interactive user-shell surface.
- `renderCall`, `renderResult`: TUI components.
- `describeCall`, `describeResult`: semantic tool views for TSP terminals.

### File write fallback (`registerFileWriteFallback`)

`write`, `edit` and `apply_patch` perform the real byte-write to an ordinary file
path through one shared primitive
(`file ? file.write(content) : Bun.write(dst, content)`). When that primitive fails
with a permission error (`EPERM`/`EACCES`/`EROFS` — every other error, such as
`EISDIR`, is unaffected), the coding agent consults handlers registered
via `pi.registerFileWriteFallback` before giving up:

```ts
import type { FileWriteFallbackHandler } from "@oh-my-pi/pi-coding-agent";

const writeThroughBroker: FileWriteFallbackHandler = async (req, ctx) => {
	// req: { dst: string; content: string; cause: unknown; sessionId: string | undefined }
	const ok = await myPrivilegedWriter.write(req.dst, req.content);
	return ok;
};

pi.registerFileWriteFallback(writeThroughBroker);
```

Handlers run in registration order; the first one to resolve `true` counts as the
bytes being durably on disk, and the native tool continues exactly as if its own
write had succeeded — including recording its file snapshot under the real
destination path, so a later hashline `edit` on that path keeps working. A
throwing handler is logged and skipped in favor of the next one — per handler, so a
later handler registered by the same extension still runs; if every handler
returns `false` (or none are registered), the original error is rethrown.
When Bun masked a denied parent `mkdir` as `ENOENT`, the recovered denial is
attached as the original error's `cause` if it has none. Intended for a host
that embeds the agent inside a sandbox denying direct filesystem writes but
exposing a privileged write channel.

`req.dst` is the **symlink-resolved** destination, not the path the tool was given.
The kernel follows every component above the last, so `ws/link/file` under a
`ws/link -> /elsewhere` link lands outside `ws` while still looking in-workspace, and
a prefix allowlist in your handler would pass on that innocent-looking path. For a
write the final component is followed too, so it is resolved as well; for a delete it
is not, because `unlink` removes a link rather than what it points at (so a delete
`req.dst` may itself name a link). Treat `req.dst` as authoritative and do not
re-derive the target from anything else. When the real destination cannot be
established — a dangling final link, or an ancestor this process may not resolve — no
handler is consulted at all and the original error is rethrown, because there is no
destination to hand a privileged writer.

Two details matter when the destination is outside what the host allows:

- **A missing parent directory.** `Bun.write` creates missing parents itself, and
  when that `mkdir` is the operation being denied it reports the subsequent
  `open()`'s `ENOENT` rather than the denial. The agent redoes the `mkdir`
  explicitly to recover the real errno, so this still reaches a handler — with
  `req.cause` set to the `mkdir` denial. In that case `req.dst`'s parent does not
  exist yet and the handler is responsible for creating it. An `ENOENT` with a
  genuinely creatable or invalid parent is not diverted. (`apply_patch` creates the
  parent as a separate step before writing; that `mkdir` tolerates a denial when a
  fallback is registered, so the write still reaches the handler.)
- **A hashline `MV`.** `edit`'s move writes its destination directly rather than
  through the LSP writethrough. It is routed to the same handlers, and the source
  unlink goes to the delete seam below, so a move out of a directory you cannot
  write completes too.

This is deliberately not an interception of every write the agent can make. A
permission error from these surfaces as it does today, with no handler consulted:

- `write` to an archive member (`foo.zip:entry`) or to a SQLite row. Neither is a
  byte-write to `dst`: an archive rewrite reads the whole archive, replaces one
  entry, writes a temp file and renames over the original, so what lands is a whole
  binary container rather than the string the tool was handed; a SQLite write is a
  row operation inside the database engine with no byte payload at all. Brokering
  either needs a different request shape than "these bytes belong at this path".
- The ACP bridge's `writeTextFile`, which hands the write to a remote client.
- The `lsp` tool's own writes: applying a workspace edit or code action, and the
  Biome formatter, which writes the buffer and then shells out to `biome format
--write` — a subprocess write no in-process seam can reach.

### File delete fallback (`registerFileDeleteFallback`)

Removing a file is a different primitive from writing one, and it has its own seam:

```ts
pi.registerFileDeleteFallback(async (req, ctx) => {
	// req: { dst; cause; confirmedFile; sessionId } — no `content`.
	return await myPrivilegedWriter.unlink(req.dst);
});
```

It covers `edit`'s `REM`, the source side of a hashline `MV`, and `apply_patch`'s
delete op, and follows the same rules as the write seam: same permission codes, first
`true` wins, a throwing handler is skipped, the original error is rethrown if none
succeed, and nothing happens at all when no handler is registered. Two differences:

- **`ENOENT` is never diverted.** Nothing is created on the way to an unlink, so a
  missing file genuinely is missing — `REM` turns it into a not-found error.
- **A handler must unlink, never remove recursively.** `unlink` on a directory reports
  `EPERM` on macOS, which is indistinguishable from a sandbox denial by error code
  alone, so the seam `lstat`s the target and refuses to divert a directory. But when
  the target's own metadata sits behind the same boundary that denied the unlink —
  the common sandbox case — that check cannot be resolved, and `req.dst` may then be a
  directory. `req.confirmedFile` is `true` only when the seam positively established
  the target is a plain regular file; a symlink reports `false` too, since unlinking a
  link is fine but resolving it acts on something else entirely. A privileged helper
  that recursively removes `req.dst`, or realpaths it first, would act far outside
  what a tool that only ever removes one file asked for.

**Registering for deletes is deliberately separate from registering for writes.** A
write handler brokers `req.content` to `req.dst`; if a delete request reached it, the
missing content invites brokering an empty write and _truncating_ the file that was
meant to be removed. A write-only handler therefore never sees a delete.

Two lifecycle constraints, which apply to both seams:

- **Register during extension load** (from the default factory), like other
  `register*` calls. Handlers are installed when `ExtensionRunner.initialize` runs;
  an extension that registered nothing by then is skipped entirely, so a first
  registration made later never takes effect. The `ctx` a handler receives is built
  per invocation, not captured at install time, so `ctx.cwd` and `ctx.hasUI` describe
  the session as it is when the mutation is denied — a workspace change (`/move`) is
  reflected in the next request rather than pinned to load time.
- **The registries are process-wide.** A process can host several sessions (a subagent
  gets its own runner), so a handler may be consulted for a denied write or delete
  from any session in the process — not only the one whose extension registered it.
  This is deliberate: a host that registers once in its top-level session still
  expects its subagents' writes brokered, including sessions without inherited
  extension factories. Restricted children retain parent-loaded hooks but do not
  discover ambient extensions. `req.sessionId` names the session that issued the
  mutation (`undefined` when it did not come from a tool call), and
  `ctx.sessionManager.getSessionId()` names the handler's own — compare them to make
  the decision per session. It matters most before prompting: `ctx.ui` belongs to the
  handler's session, not necessarily to the one being asked about. Handlers are
  removed on `session_shutdown`.

With nothing registered none of this engages: the primitive runs exactly as it did
before and performs no extra syscalls.

## UI integration points

`ctx.ui` implements the `ExtensionUIContext` interface. Support differs by mode.

Every dialog that waits for an answer opens a run-state wait the session publishes
(`user_wait_start`/`user_wait_end`), named by what the call asks. A dialog whose method does not say
how to classify it — a `select` a host raises in place of an approval dialog, for one — declares it
with `ExtensionUIDialogOptions.waitKind` (`"permission"` or `"question"`), or with
`ExtensionCustomOptions.waitKind` on `custom`; without it the dialog reads as a question, and
`approve` always reads as a permission. A dialog given a `timeout` opens no wait: it settles on its
own, so its time stays the agent's. While a wait is open its frame is the whole run-state report, so
a dialog that gives no words of its own is reported under a generic label rather than under some
other operation's.

A dialog raised for a tool call names it. A dialog raised while the call executes — `ctx.ui` inside
a registered tool, a built-in tool's own `ctx.ui`, a host's approval opened through
`session.waitForUser` — is attributed to that call from the execution itself; a caller that raises a
dialog for a call it is not executing declares it with `ExtensionUIDialogOptions.toolCallId`. The
frame the session publishes carries every waiting call in `toolCalls`, so a surface watching one
call sees its own dialog settle — which is not the moment the last dialog settles, and not something
another dialog's words can be read to mean. A dialog raised outside any call, and one raised by work
a finished call left running, name none and own none: nothing retires their caller's record but its
own end.

Attribution names a run of a call, never the id on its own. Two agents in one process can hold the
same tool-call id at once and are never confused for each other; an executor bound to no agent
claims none of theirs; and a call that `retry` runs again is a new run — the earlier one being over
says nothing about this one, and a dialog left open stops naming its call the moment the run that
raised it ends, so the next run of that id answers for itself. Within a live run, timers and
detached promises keep the identity, and a `ui` handed to a call keeps the run it was handed to —
so a holder that keeps that `ui` past the call names nothing with it, not even while a later run
of the same call is executing. Some boundaries lose the ambient identity: a `worker` callback, and
work resumed on an `AsyncResource` created before the run. Pass `toolCallId` explicitly from such a
callback when the dialog is still that call's.

A host that wraps `trackUserWaits` must forward the whole frame to `session.waitForUser`. An
adapter that copies only some fields drops the dialog's ownership, and the wait then falls back to
whatever run is executing around it — which, inside a nested `invokeTool`, is the child rather than
the parent that raised the dialog.

None of this survives a restart: waits are not persisted, so reopening a session restores no open
dialog and approves nothing — an unfinished call that was waiting comes back with no wait and no
answer.

### Interactive mode (`extension-ui-controller.ts`)

Supported:

- dialogs: `select`, `confirm`, `input` (honors `ExtensionUIDialogOptions.secret` by masking typed characters as bullets), `editor`, optional `askDialog`
- input editing: `setEditorText`, `getEditorText`, `pasteToEditor`, `editor`; `supportsEditor` indicates whether paste updates a local or remote composer (absent means unsupported)
- autocomplete stacking: `addAutocompleteProvider(factory)` wraps the built-in editor provider (factories apply in registration order and re-apply on every slash-command refresh)
- terminal title and working message (`setTitle`, `setWorkingMessage`)
- notifications/status/editor text/terminal input/custom overlays
- theme listing/loading by name (`setTheme` supports string names)
- tools expanded toggle
- `rerenderMessage(timestamp)`: draws the assistant reply with that `message.timestamp` again, re-running the [assistant text renderers](#assistant-text-renderer); a no-op while `extensionRenderers.assistantText` is off
- `refreshTranscript(ids)`: asks the [transcript presenters](#transcript-presenter) again for the blocks with those ids and redraws the ones whose display changed
- `getLinkClicksAvailable()`: whether picking a [claimed link](#extension-link-schemes), by its hint tag or a click, raises `link_activate` right now

Current no-op methods in this controller:

- `setFooter`
- `setHeader`

`ctx.ui.setEditorComponent(factory)` is wired to the live editor; the factory
must return a `CustomEditor` subclass, not a plain `Editor`/`EditorComponent`.
`ctx.ui.getEditorComponent()` returns the factory currently installed (or
`undefined` for the built-in editor), so an extension can wrap another
extension's editor instead of replacing it; inside a factory it still returns
the previous one.
`setWidget` renders widget components above or below the editor via
`setHookWidget(...)` (`placement: "aboveEditor" | "belowEditor"`; string arrays show
up to 10 content lines plus a truncation notice). Pass `undefined` to remove a
widget. `setEditorText` and `pasteToEditor` request a repaint after mutating the
editor.

#### Launching terminal commands

`ctx.ui.openTerminal(request)` is available only in the interactive TUI. It creates a
multiplexer pane or provider-native group (a tmux window, Zellij/Herdr/Orca tab, or CMUX
workspace—not an OS window) and returns the reported native ID, plus a `warning` when
the provider started the command but could not show it where requested. RPC, ACP,
print, and headless contexts do not provide this optional method. The request type and
supported provider set derive from canonical launch capabilities: tmux, Zellij,
Herdr, CMUX, and Orca are supported; screen and wmux remain recognized by the
multiplexer taxonomy but are currently unsupported.

Provider-specific session detection is centralized in
`@oh-my-pi/pi-tui/terminal-multiplexer`, which registers one module per multiplexer.
`hasTerminalMultiplexerSession(provider, env)` checks explicit session markers, while
`classifyTerminalMultiplexer(env)` names the multiplexer hosting the process: session
markers first, then a `tmux`/`screen` `TERM` fallback, then outer applications such as
Orca, so a multiplexer running inside Orca wins. `isInsideTerminalMultiplexer(env)` is
true only when the classified multiplexer owns the screen grid; Orca keeps the
direct-terminal render path. A classified multiplexer does not prove that a nested
provider session or a native pane ID exists.

The TUI host injects this capability; extensions do not need to import dispatcher
code to use it.

Built-in OMP callers can pass `classifyTerminalMultiplexer(env)` to
`getTerminalLaunchPlacement(...)` for support and presentation metadata or as the
first argument to `createDefaultTerminalLaunchRequest(...)` for a validated
provider-default request. The factory also takes a placement, command argv, cwd, and
optional shell confirmation. Both helpers are exported by
`src/subprocess/terminal-launch.ts`.
Placement lookup returns the provider display name, user-facing group label (such as
`pane`, `tab`, or `workspace`), and any required shell grammar, or an error when no
multiplexer is detected or the provider does not support that placement. The request
factory returns `{ request }` or `{ error }`, validates the constructed request, and
leaves provider-specific target, focus, direction, and execution options unset so the
backend applies its own defaults. For shell-input launches, pass `shellGrammar: "posix"`
only after confirming the destination shell uses POSIX grammar; the factory rejects
a missing assertion. Extensions can continue using `ctx.ui.openTerminal(...)` with
explicit typed requests.

```ts
const result = await ctx.ui.openTerminal?.({
	multiplexer: "tmux",
	placement: "pane",
	command: ["bun", "run", "dev"],
	cwd: ctx.cwd,
	target: process.env.TMUX_PANE!,
	focus: false,
	execution: "direct",
});
```

Targets are provider-native IDs/refs, with different meanings by placement:

- tmux pane placement targets a pane ID and defaults to `TMUX_PANE`; new-window
  targets are session names/IDs and may be omitted inside the current TMUX session.
  An explicit pane or session target can address the CLI when `TMUX` is unset.
- Zellij pane placement may target an existing tab ID (Zellij 0.44.1 or newer).
  New-tab creation has no target option. Both require an active `ZELLIJ` session.
- Herdr pane placement targets a pane ID and defaults to `HERDR_PANE_ID`; tab
  placement targets a workspace ID and defaults to `HERDR_WORKSPACE_ID`. The
  destination must be in an active Herdr pane or workspace.
- Orca pane splits resolve `ORCA_PANE_KEY` to the current terminal handle;
  detection requires both `ORCA_PANE_KEY` and `ORCA_WORKTREE_ID`. Tab creation
  defaults to worktree `id:<ORCA_WORKTREE_ID>`; an application label alone is
  insufficient to detect an Orca session. Targets, titles, and commands are passed
  as `--flag=value`, so a value starting with `--` stays data.
- CMUX pane placement targets a surface ID; workspace placement targets a window
  ID. Both targets may be omitted when the corresponding CMUX context is active.
  An explicit surface target is authoritative and is not combined with the ambient
  workspace. Socket-path and transport markers alone do not establish an active
  local CMUX surface.

Unsupported target combinations fail rather than being ignored. Capability checks
use provider identity markers or a native target, not `TERM` alone. `focus` controls
apply only where a placement supports them: tmux uses `-d` when false, Zellij uses
`--no-focus` (Zellij 0.45.0 or newer), Herdr uses `--focus`/`--no-focus`, and CMUX
passes `--focus true|false` to both split and workspace creation. Orca tab creation
maps `focus: true` to `--focus`; otherwise focus follows Orca's default. Orca pane
splits have no focus option. When Orca cannot show a new tab, it starts the command
in a background terminal, and the result's `warning` says so.

Execution is provider-specific. tmux execs a multi-argument command directly but runs
a single argument through its configured `default-shell -c`, which may be fish, Nushell,
or another non-POSIX shell. For one-argument direct launches the dispatcher prefixes
`/usr/bin/env --`, keeping executables with spaces, leading dashes, or shell
metacharacters as data; a one-argument executable name containing `=` is rejected
because `env` reads it as an assignment. `execution: "shell"` POSIX-quotes the argv
and runs it with `/bin/sh -c`, independent of `default-shell`. tmux format-expands its
start directory, so the dispatcher passes every `#` in `cwd` as `##`. Zellij accepts
direct argv execution. Zellij options that need a newer CLI than the one installed
(tab placement before 0.44.0, `target` before 0.44.1, `focus: false` before 0.45.0) fail before anything is created,
with an error naming the required version; the dispatcher checks `zellij --version`
once per process.

Herdr `pane run` types text into the destination's interactive shell, so the
adapter writes the POSIX-quoted argv to a private, self-deleting `/bin/sh` script
under the temp directory and types only its absolute path. Any interactive shell
that runs a bare path (POSIX shells, fish, Nushell) launches the exact argv, so
Herdr requests take no `shellGrammar`. Herdr launches are rejected on Windows.

CMUX `--command` and Orca `terminal split`/`terminal create`
submit shell command text to the destination's interactive shell rather than
launching argv directly. Their requests therefore require `shellGrammar: "posix"`.
Set it only after confirming that the destination shell accepts POSIX syntax; it
is not inferred from the local OS or `$SHELL`, and the configured shell is not
guessed. Without that assertion, do not request a CMUX or Orca launch.
Once asserted, argv words are quoted with the shared POSIX shell-quoting helpers.
Orca split/create have no `--cwd` flag, so the adapter prepends
`cd <quoted-cwd> &&` before the quoted command in `--command`; CMUX split also
changes directory inside its shell before entering the command. These quotes are
not claimed to work in Nushell, PowerShell, `cmd.exe`, or other shell grammars.
The Orca CLI is resolved in Orca's documented order: `ORCA_CLI_COMMAND` when set,
`orca-dev` in an Orca development checkout (`ORCA_DEV_REPO_ROOT`), `orca-ide` on Linux
outside an Orca terminal, and `orca` otherwise.

Because these commands are submitted as terminal input, shell-input requests
reject C0/C1 control bytes and DEL in command arguments before creating a pane or
workspace; CMUX and Orca also reject them in `cwd`, which is embedded in their
shell command. The restriction is not applied to direct tmux or Zellij argv,
where argument newlines remain data rather than terminal input.

Herdr, Zellij, and Orca `window` placements create tabs; CMUX creates a workspace.
Provider-specific fields include pane direction, Zellij floating panes/names,
Herdr tab labels, and CMUX workspace names. Zellij floating panes cannot specify a
split direction, and Zellij new-tab creation cannot target a tab. tmux returns
required pane (`%...`) or window (`@...`) IDs; Zellij 0.44.0 and newer report the pane ID
as `terminal_<id>` and tab IDs as numeric strings, while older Zellij pane launches report
none, so `result.id` is unavailable; Herdr requires pane/tab IDs in
its JSON response. CMUX reports workspace/pane IDs when present, but its JSON
response may omit an ID, in which case `result.id` is unavailable.
Orca returns a pane handle at `result.split.handle` or a tab handle at
`result.terminal.handle`; the top-level JSON `id` is the RPC request ID, not the
terminal handle.

`cwd` must be an absolute path. A request that is not an object or names an unknown
multiplexer or placement rejects with a `TypeError`. Every other failure, including a
recognized provider or placement without launch support, rejects with a sanitized
`TerminalLaunchError` naming the provider, operation, and exit status when available;
command argv and CLI output are not included. CMUX and Orca reject malformed JSON
responses without retrying creation.

There is no shared environment override: each multiplexer applies its own
environment propagation rules; the dispatcher does not synthesize uniform variable
inheritance. Request argv stays separate for direct backends; only shell-input
backends turn argv into shell text, under the required POSIX grammar assertion.

### RPC mode (`rpc-mode.ts`)

`ctx.ui` is backed by RPC `extension_ui_request` events:

- dialog methods (`select`, `confirm`, `input`, `editor`) round-trip to client responses; `input` forwards `ExtensionUIDialogOptions.secret` as an unnegotiated host hint (`secret?: boolean`) on the `extension_ui_request` frame
- fire-and-forget methods emit requests (`notify`, `setStatus`, `setWidget` for string arrays or removal, and `setEditorText` as `method: "set_editor_text"`); `pasteToEditor` falls back to `setEditorText`
- `setTitle` emits only when `PI_RPC_EMIT_TITLE` is `1`, `true`, `yes`, or `on` (case-insensitive)

Unsupported/no-op in RPC implementation:

- `onTerminalInput`
- `custom`; optional `askDialog` is absent
- `getEditorText` returns `""`; `getEditorComponent` returns `undefined`
- `setFooter`, `setHeader`, `setEditorComponent`, `addAutocompleteProvider`
- `setWorkingMessage`
- theme switching/loading (`setTheme` returns failure)
- tool expansion controls are inert

### Print/headless/subagent paths

When no UI context is supplied to runner init, `ctx.hasUI` is `false` and methods are no-op/default-returning. Both `--mode rpc --no-ui` and `--mode rpc-ui --no-ui` take this path for extensions; `rpc-ui` tool dialogs remain enabled.

### ACP mode

ACP installs an elicitation-bridged UI context (`createAcpExtensionUiContext` in
`modes/acp/acp-agent.ts`). `ctx.mode` is `"rpc"` and `ctx.hasUI` is `true`.
`select`/`confirm`/`input`/`editor` and optional `askDialog` round-trip as ACP form
elicitations; defaults are returned when the client lacks `elicitation.form`, and `input` returns `undefined` without emitting a form elicitation when `dialogOptions.secret` is `true`.
The non-elicitation surface (widgets, editor control, theming, terminal input,
autocomplete stacking) is inert; `notify` logs a debug notification.

## Session and state patterns

For durable extension state:

1. Persist with `pi.appendEntry("com.example.my-extension.state", data)`, or with `pi.appendEntryConfirmed` when what you do next must not happen unless the entry survives ([Confirmed delivery](#confirmed-delivery)). The `customType` namespace is global: use a package- or reverse-domain-qualified value and avoid the core-reserved values in the [`custom` session-entry reference](./session.md#custom).
2. Rebuild state from `ctx.sessionManager.getBranch()` on `session_start`, `session_branch`, `session_tree`.
3. Keep tool result `details` structured when state should be visible/reconstructible from tool result history.

Entries before the latest compaction, and entries off the current branch (which `getEntries()` returns too), keep their large values (message content, tool `details`, summaries) on disk and read them on access, so rebuilding from types, roles, ids, timestamps, `stopReason`, `toolCallId` and `custom` data reads nothing back, while a large value of an older entry is read back when you touch it ([cold store](./session.md#older-entry-bodies-the-cold-store)). Never change an entry object you read: values read from an older entry are frozen (a write into them throws), and a change made in place is not persisted.

Example reconstruction pattern:

```ts
pi.on("session_start", async (_event, ctx) => {
	let latest;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === "com.example.my-extension.state") {
			latest = entry.data;
		}
	}
	// restore from latest
});
```

For an open-time reader, declare a reducer with `pi.registerSessionReducer(reducer, settings?)`. It has an `id`, a positive integer `version`, a `scope` of `"path"` or `"file"`, a `retains` text saying what its stored state keeps, `init()`, `step(state, entry, { onPath })`, an optional `bound(state, builtAt)`, `read(state, now, query, history?)` and a `validate(state)` type guard. State must survive a JSON round trip. `step` mutates its own state and must not read the clock or settings; capture dependent settings when registering and apply expiry in `read`. A state that keeps an older entry by its id alone reads the entry's body through `history`, which reads entries by id as the caller holds them (`ctx.sessionManager.readReducer` reads them from the session's own entries); without a reader, or for an entry it does not hold, throw `SessionHistoryNotLoadedError`. `history` is optional: a reducer that does not use it keeps its existing three-argument `read(state, now, query)` implementation and behavior, and needs no change. Read its answer through `ctx.sessionManager.readReducer(reducer, query)`.

Reducer ids belong to the extension's resolved module path. Another extension cannot register the same id; the error names both owners. The same module bytes loaded from another path are another owner. Rebinding the same prepared extension, including in another thread or session, keeps its ownership and module hash. An inline extension (a host's factory) owns ids by factory identity, not display name: a child session in the same process that rebinds the same factory keeps its ownership, and another factory under the same display name cannot take the id. That identity lasts only for the process. Only that reducer or a rebind under the same declaration may read its recorded state. Changing a registered setting invalidates warmed reducer reads as well as stored records.

The compaction record ([`compaction`](./session.md#compaction)) stores each reducer's state independently, after `bound` where you give one: keep only what your reader can name inside its window and give back a bounded state unchanged. A fold from `init()` over every entry is never bounded. A `read` that needs what the bound dropped must throw `SessionHistoryNotLoadedError`, exported with `SessionReducer` from `@oh-my-pi/pi-coding-agent`, naming your reducer and what it needed. A caller holding complete history can fold it from init; a partial-history caller must obtain that history before retrying. Neither may answer from the shorter history. The digest includes each reducer's id, owner, version, scope, `retains`, captured settings and the extension module's hash. The loader captures that hash when importing the module and keeps it on a prepared factory when rebinding it; changing the file after import does not change the identity of the running code. A record built under another digest is refused whole: every reducer, the core ones included, then reads complete history. Moving an extension to another path therefore refuses the records built before the move, and a record built while an inline factory's reducer is registered is refused in every other process. The `"core."` id prefix is reserved. Synchronous reducer reads are unavailable across tool-worker thread boundaries, as transcript reads are.

Each compaction entry carries a resume record ([`compaction`](./session.md#compaction)): the reducers' states, and copies of the older entries your carry rules keep, so a resume can later read only the entries from the newest compaction on. Declare what it copies of your entries with `pi.registerCarryRule(name, rule, options?)` at load, one rule per name: `name` is a `customType` you write (`appendEntry`, `sendMessage`) or the name of one of your tools, whose results it then covers:

| Rule               | What the record copies of the entries before the compaction's cut |
| ------------------ | ----------------------------------------------------------------- |
| `"newest-on-path"` | the newest one on the branch the compaction is on                 |
| `"newest"`         | the newest one on any branch                                      |
| `"all-on-path"`    | every one on the branch the compaction is on                      |
| `"all"`            | every one, on any branch                                          |
| `"none"`           | none                                                              |

The reconstruction above reads only the newest state entry on the branch, so it needs `"newest-on-path"`:

```ts
pi.registerCarryRule("com.example.my-extension.state", "newest-on-path");
```

A newest rule keeps one entry for each value of the `data` (or `details`) field `options.key` names, such as one record per peer. Of each key the newest entry counts. When it is out of force at the compaction, older entries of its key stay ended: `options.maxAgeMs` after its `timestamp`, or at the Unix ms its `data` field `options.untilField` holds, whichever comes first. If a copied entry names several keys, the record also keeps the newest entries of its other keys, even expired ones, so another compaction cannot revive an ended key. Readers must choose the newest entry per key before applying expiry:

```ts
pi.registerCarryRule("com.example.my-extension.peer-cursor", "newest", { key: "peer" });
pi.registerCarryRule("com.example.my-extension.delivered", "all", { maxAgeMs: 72 * 60 * 60 * 1000 });
```

Where your readers take only some entries, or read entries by a key that spans fields, pass a `CarryRuleSpec` instead of a rule name:

| Field                     | What it does                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rule`                    | one of the rules above                                                                                                                                                                                                                                                                                                                                                           |
| `accepts(entry, context)` | the entries your readers take; one they pass over (malformed, another session's) is neither copied nor hides an older one                                                                                                                                                                                                                                                        |
| `key`                     | a field name, or `(entry, context) => string \| string[]`: a newest rule keeps one entry per value, and an entry with several keys while it is the newest of any                                                                                                                                                                                                                 |
| `untilField`, `maxAgeMs`  | as above                                                                                                                                                                                                                                                                                                                                                                         |
| `version`                 | a number or string you raise whenever what a function gives changes while neither its source text nor your module file does (code in another file your module imports, captured configuration): it goes into the rules' digest, so a record built under the old behavior is not read. A change to your module file needs no version: the digest holds a hash of the file's bytes |

A function that throws leaves the compaction's record out, with a warning naming the name and the function; the compaction itself is written, and a resume reads the whole session. A reader that folds many entries, keeps a bounded number of them or reads a few fields of large ones declares a reducer instead, and the rule `"none"` for its names.

`context` holds the record's `sessionId`, the compaction's time `now`, and whether the entry lies on the branch the compaction is on (`onPath`). This self-contained extension keeps receipts keyed on two fields and the latest delivery time of each event in the last 72 hours. It does not claim to recover first deliveries: forgetting an old delivery is safe for a maximum, not for a first-seen ledger.

```ts
// delivery-window.ts
import { type ExtensionAPI, SessionHistoryNotLoadedError, type SessionReducer } from "@oh-my-pi/pi-coding-agent";

const WINDOW = 72 * 60 * 60 * 1000;
interface DeliveryState {
	latest: [string, number][];
	from: number | null;
}
const deliveries: SessionReducer<DeliveryState, [string, number][], number | undefined> = {
	id: "com.example.my-extension.deliveries",
	version: 1,
	scope: "file",
	retains: "each event's latest delivery time in the last 72 hours",
	init: () => ({ latest: [], from: null }),
	step(state, entry) {
		if (entry.type !== "custom" || entry.customType !== "com.example.my-extension.delivered") return;
		const data = entry.data;
		if (typeof data !== "object" || data === null || !("event" in data) || !("at" in data)) return;
		if (typeof data.event !== "string" || typeof data.at !== "number" || !Number.isFinite(data.at)) return;
		const known = state.latest.find(item => item[0] === data.event);
		if (known) known[1] = Math.max(known[1], data.at);
		else state.latest.push([data.event, data.at]);
	},
	bound: (state, builtAt) => ({
		latest: state.latest.filter(([, at]) => at > builtAt - WINDOW),
		from: Math.max(state.from ?? -Infinity, builtAt - WINDOW),
	}),
	read(state, now, since = now - WINDOW) {
		if (state.from !== null && since < state.from) {
			throw new SessionHistoryNotLoadedError("read com.example.my-extension.deliveries (deliveries before its window)");
		}
		// Sorting keeps the answer independent of when a dropped event was first encountered.
		return state.latest.filter(([, at]) => at > since).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
	},
	validate: (state): state is DeliveryState =>
		typeof state === "object" && state !== null &&
		"from" in state && (state.from === null || (typeof state.from === "number" && Number.isFinite(state.from))) &&
		"latest" in state && Array.isArray(state.latest) &&
		state.latest.every(item => Array.isArray(item) && item.length === 2 &&
			typeof item[0] === "string" && typeof item[1] === "number" && Number.isFinite(item[1])),
};

export default function deliveryWindow(pi: ExtensionAPI) {
	pi.registerCarryRule("com.example.my-extension.receipt", {
		rule: "newest",
		accepts: (entry, context) => entry.type === "custom" &&
			typeof entry.data === "object" && entry.data !== null &&
			"session" in entry.data && entry.data.session === context.sessionId,
		key: entry => {
			const data = entry.type === "custom" ? entry.data : undefined;
			if (typeof data !== "object" || data === null || !("message" in data) || !("attempt" in data)) return [];
			return `${data.message}#${data.attempt}`;
		},
		maxAgeMs: WINDOW,
	});
	pi.registerCarryRule("com.example.my-extension.delivered", "none");
	pi.registerSessionReducer(deliveries);
}
```


A `custom` entry or `custom_message` of a type with no rule is copied wherever it lies, which a type written on every turn soon makes larger than the record's 256 KiB cap, and so are the results of a tool with an `onSession` handler that declares no rule; a record over the cap is left out, and a resume then reads the whole session. The rule applies in every session of the process; a later call for the name replaces an earlier one, and the next compaction then builds its record from every older entry (the record holds a digest of every rule, each function's source text and the rule's `version` included). The call throws for any other rule or option and for a type omp itself writes.

Unknown options, including the removed `fold`, `project`, `limit` and `pathTime`, raise a `TypeError` naming the option and directing the extension to `registerSessionReducer`, even when their value is `undefined`. They are never silently ignored. The `options` argument takes only `key`, `untilField`, `maxAgeMs` and `version`: `rule` and `accepts` belong to a `CarryRuleSpec`, so passing them as options raises the same error instead of replacing the rule name.

Passing `null` as the `options` argument raises a `TypeError` that names `CarryRuleOptions`.

### Session-entry roles (`message.role` is camelCase)

When you iterate `ctx.sessionManager.getBranch()`, each persisted entry has a `type`
(`message`, `custom_message`, `branch_summary`, `compaction`, …; the
[session-entry model](./session.md#entry-taxonomy) is the reference). A `type: "message"`
entry carries an `AgentMessage` under `entry.message`, whose `role` discriminant is
**camelCase** — not the snake_case used by the raw LLM wire format or by the
`tool_call` / `tool_result` **hook** names above:

| Persisted `entry.message.role` | Meaning                                                                    |
| ------------------------------ | -------------------------------------------------------------------------- |
| `user`                         | User / tool-feedback turn.                                                 |
| `developer`                    | Developer-role instruction turn.                                           |
| `assistant`                    | Model turn. Tool calls are `{ type: "toolCall" }` blocks inside `content`. |
| `toolResult`                   | One tool's result — **not** `tool_result`. Has `toolCallId` / `toolName`.  |
| `bashExecution`                | Standalone `!`-bash run.                                                   |
| `pythonExecution`              | Standalone python run.                                                     |
| `hookMessage`                  | Legacy hook-injected message (migration only; use `custom`).               |
| `fileMention`                  | Inlined `@file` mention contents.                                          |

Three roles in reconstructed agent context come from dedicated source entries in
extension-facing branch history; `getBranch()` exposes those source entries instead:

| Persisted `entry.type` | Reconstructed `message.role` | Meaning                               |
| ---------------------- | ---------------------------- | ------------------------------------- |
| `branch_summary`       | `branchSummary`              | Summary of an abandoned branch.       |
| `compaction`           | `compactionSummary`          | Compaction summary turn.              |
| `custom_message`       | `custom`                     | Message sent through `pi.sendMessage` |

`toolCall` is a **content-block type**, not a role: a tool call is a block in the
`assistant` message's `content` array, and the paired result is a separate entry with
`role: "toolResult"`. Match these values **verbatim** — a filter that compares against
snake_case constants, or lowercases `role` first (`"toolResult"` → `"toolresult"`), matches
no branch and **silently drops** the entry with no error or log, so a session capture keyed
off `role` loses every tool result while user/assistant text still flows through.

```ts
for (const entry of ctx.sessionManager.getBranch()) {
	switch (entry.type) {
		case "custom_message":
			// pi.sendMessage payload: entry.customType, entry.content
			break;
		case "branch_summary":
			// reconstructed as role: "branchSummary"
			break;
		case "compaction":
			// reconstructed as role: "compactionSummary"
			break;
		case "message":
			switch (entry.message.role) {
				case "assistant":
					// tool calls: entry.message.content.filter(b => b.type === "toolCall")
					break;
				case "toolResult":
					// entry.message.toolCallId, entry.message.content
					break;
			}
			break;
	}
}
```

## Rendering extension points

## Composer shape renderer

`registerComposerShape` adds an extension-owned input-editor layout to **Appearance → Composer Shape**. Register it from the extension factory; the renderer is used by the live editor and its settings preview.

```ts
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { ComposerStyle } from "@oh-my-pi/pi-tui";

const dockStyle: ComposerStyle = {
	id: "acme-dock",
	sideBorders: false,
	verticalChrome: 1,
	statusAttachment: "none",
	bottomBar: "full",
	bottomBarGap: true,
	defaultPromptGutter: "❯ ",

	defaultPaddingX: () => 0,
	sideChromeWidth: () => 0,
	renderTop: ({ box, width, borderColor }) => borderColor(box.horizontal.repeat(width)),
	renderRow: ({ gutter, text, pad }) => [gutter + text + pad],
	renderBottom: () => undefined,
};

export default function (pi: ExtensionAPI) {
	pi.registerComposerShape({
		label: "Acme Dock",
		description: "Prompt below a single rule",
		style: dockStyle,
	});
}
```

`ComposerShapeDefinition` contains:

- `label`: required selector label.
- `description`: optional selector detail.
- `style`: the complete `ComposerStyle` rendering contract. `style.id` is also the persisted `composer.shape` value.

Use a package-qualified, non-empty, trimmed `style.id`. Built-in ids (`box`, `band`, `claude`, `pi`, `borderless`, `rule`, `field`, and `rail`) cannot be replaced. For collisions between extensions, the later registration wins. If the extension is unavailable while its id remains configured, the editor falls back to `box`.

### `ComposerStyle` layout metadata

- `filledSurface`: whether the style paints its own row foreground through `surfaceColor`. Omitted values retain filled behavior for extension-owned ids; set `false` to receive the host's themed text color.
- `sideBorders`: whether content rows own side chrome. This controls cursor reserve, IME layout, and scrollbar behavior; it is not merely descriptive.
- `verticalChrome`: exact number of fixed top/bottom chrome rows (`0`, `1`, or `2`) used for editor height budgeting.
- `statusAttachment`: `"top-border"` receives the embedded status gauge, `"top-band"` uses the flush soft-capped status band above the input, `"top-rule-chip"` receives the right status group for docking on a rule, and `"none"` detaches status from the editor chrome.
- `bottomBar`: standalone status content below the editor: `"none"`, `"left"`, or `"full"`.
- `bottomBarGap`: whether a blank row separates the editor from a standalone bottom status bar.
- `defaultPromptGutter`: prompt text used when the host supplies no override.
- `defaultPaddingX(themePaddingX)`: horizontal padding selected for this style.
- `sideChromeWidth(paddingX)`: visible cells consumed on **each** side of a content row, including padding and border/rail glyphs.

`renderTop` and `renderBottom` return one styled terminal row or `undefined`. `renderRow` returns one or more styled rows. Every normal rendered row must occupy exactly `ctx.width` visible cells; ANSI escape sequences have zero width. Preserve the supplied `gutter`, `text`, and `pad` instead of reflowing or truncating them.

### Renderer context

All render methods receive `width`, `paddingX`, the theme's `box` glyphs, and three styling functions:

- `borderColor(text)`: ordinary frame/rule color.
- `accentColor(text)`: stable accent for shape-defining rails or caps.
- `surfaceColor(text)`: composer background fill that survives nested SGR resets in decorated input.

`topBorder`, when present, is already-styled status content with its visible `width`. A top renderer owns its placement and must leave the final line at `ctx.width`.

`renderRow` additionally receives:

- `gutter`, `text`, and `pad`: pre-rendered content pieces.
- `isLastRow`: last visible input row.
- `cursorOverflow`: cells consumed from the right chrome by an end-of-line cursor.
- `imeSafeCursorTail`: omit right-side cells after the cursor so terminal-local IME preedit cannot shift the chrome.
- `scrollbarThumb`: this row intersects the editor scrollbar thumb.

The built-in implementations in `packages/tui/src/components/composer/` are the reference for framed, rule, filled-surface, and IME-safe layouts.

## Custom message renderer

```ts
pi.registerMessageRenderer("my-type", (message, { expanded }, theme) => {
	// return pi-tui Component
});
```

Used by interactive rendering when custom messages are displayed.

### Compact rows

A renderer's component may implement `isTranscriptBlockCompact(): boolean` (the `CompactTranscriptBlock` interface in `@oh-my-pi/pi-tui/chrome/transcript-container`). While it returns `true`, the message packs against neighboring compact blocks. The terminal draws no blank row between them, and Tern shows the run as one block without gaps. Empty or hidden blocks between two compact ones keep the run going.

```ts
import { type Component, truncateToWidth } from "@oh-my-pi/pi-tui";

class StatusRow implements Component {
	constructor(readonly label: string) {}
	render(width: number) {
		return [truncateToWidth(this.label, width)];
	}
	isTranscriptBlockCompact() {
		return true;
	}
}

pi.registerMessageRenderer("status", message => new StatusRow(String(message.content)));
```

The transcript asks again on every frame, so the answer can follow state such as expansion. In a plain terminal, rows in scrollback never change. If a compact message has already scrolled out and the block after it stops being compact, the blank row appears above that block in the live area. A blank row already in scrollback stays, even if the blocks around it pack later.

## Assistant thinking renderer

```ts
import { Container, Text } from "@oh-my-pi/pi-tui";

pi.registerAssistantThinkingRenderer((context, theme) => {
	const container = new Container();
	container.addChild(new Text(theme.fg("dim", `thinking chars: ${context.text.length}`), 1, 0));
	return container;
});
```

Used by interactive rendering to add display-only supplemental UI below each visible assistant thinking block. The renderer receives the already-visible thinking text, content/thinking indexes, theme, and a `requestRender()` callback for async renderers. All registered renderers that return a component are appended in registration order. Renderers must not mutate messages; the original thinking block remains the provider/session source of truth.

## Assistant text renderer

Opt-in: renderers run only while the `extensionRenderers.assistantText` setting is on (default off; **Tools → Extensions → Extension Reply Renderers**). Off, they are never called and replies draw exactly as without them.

```ts
pi.registerAssistantTextRenderer(({ message, contentIndex, text, streaming }) => {
	// Return the markdown to draw for this text block, or undefined to draw `text` unchanged.
	return streaming ? text.replace(/\{\{[^}]*$/, "") : text;
});
```

A display-only transform of each assistant text block in the main transcript, used by both the terminal renderer and the native (TSP) view. The session, `/export` and the model context keep the text as written; the native Copy action copies it as written too.

- **Context.** `message` is the message being drawn and `message.timestamp` identifies the reply. It is a deep copy: editing it, at any depth, cannot change the stored reply. `contentIndex` is the block's index in the full reply's `content`, also when the reply is drawn as segments around tool calls. For text after a tool call, `message` holds only that segment, so `message.content[contentIndex]` is not the block. `contentIndex` counts the reply's content as currently stored and replayed: when the transcript is rebuilt (for example on resume) and a reply holds tool calls that never got a result, those calls and any redacted thinking are dropped and later blocks move down, so the same block can get a smaller index. Key renderer state on `message.timestamp` and `contentIndex` only for the live session; do not persist the pair as a permanent key. `text` is the block's markdown so far, after any earlier renderer; renderers run in registration order.
- **Streaming.** The renderer is called with the full text so far each time a streaming update is drawn (`streaming: true`), and once more when the text is final (`streaming: false`): at the end of the reply, or earlier when a tool call or any other block starts after it. Deltas that arrive within one frame are drawn, and rendered, once. A block whose text and `streaming` value are unchanged since its last render reuses that output without calling the renderers again (for example a block sealed at a tool call while the call's arguments stream). Replies stream without `display.smoothStreaming`'s typing reveal while renderers are active, so a renderer never sees a partly revealed prefix. Output may be shorter than the input and may change text drawn earlier, so a reply with renderers stays in the live viewport until its turn ends instead of retiring finished rows to terminal scrollback mid-stream.
- **Failures.** `registerAssistantTextRenderer` throws for anything but a function, failing the extension's load. A renderer that throws leaves its input drawn; the failure is logged once per renderer.
- **Redraw.** Call `ctx.ui.rerenderMessage(message.timestamp)` after state the renderer reads changes (for example a click) to draw that reply again in place; it calls the renderers again even for blocks whose text is unchanged. A reply still in the live viewport just repaints; in a plain terminal, a reply with rows already in scrollback rebuilds the scrollback (as toggling thinking visibility does), which is costly, so avoid animating such replies frame by frame.
- **Links.** Links the renderer draws behave like any model-authored link. To get their clicks, give them a scheme the extension [claims](#extension-link-schemes). Relative link targets the renderer adds are not resolved against the session's working directory the way the model's own are, so Tern's native view opens them relative to its own; use absolute paths or URLs.

## Transcript presenter

Opt-in: presenters are asked only while the `extensionRenderers.transcriptPresenters` setting is on (default off; **Tools → Extensions → Extension Transcript Presenters**). Off, they are never called and every block draws as without them; turning it on or off redraws the transcript.

```ts
// Tool calls of runs that have ended: answers depend only on the block and this set.
const finished = new Set<string>();
pi.on("agent_end", (event, ctx) => {
	const ids: string[] = [];
	for (const message of event.messages) {
		if (message.role !== "assistant") continue;
		for (const part of message.content) if (part.type === "toolCall") ids.push(part.id);
	}
	for (const id of ids) finished.add(id);
	ctx.ui.refreshTranscript(ids);
});
pi.registerTranscriptPresenter(block => {
	if (block.type !== "toolCall") return undefined;
	if (block.toolName === "edit" || block.toolName === "write") return "compact";
	return finished.has(block.id) ? "hidden" : "compact";
});
```

Chooses how each block of the main session's transcript is drawn, in the plain terminal and in Tern's native view. It is display only: the session, `/export` and the model context are unchanged. It works in interactive mode with the setting on; elsewhere the presenter is registered but never asked.

- **Blocks.** A presenter receives a read-only `TranscriptBlock`. Later versions add block types: return `undefined` for a `type` you do not know.
   - `{ type: "toolCall", id, toolName, args, result?, isError, isPartial }` for a model tool call, `id` its `toolCallId`; the reads of a grouped read card are asked one by one.
   - `{ type: "message", id, message }` for a session message drawn as its own block: `custom` messages with `customType` `advisor`, `skill-prompt`, `lsp-late-diagnostic`, `async-result` (background job completions) and `launch-completion` (supervised process exits), and user `!`/`$` runs (`bashExecution`, `pythonExecution`). `id` is `String(message.timestamp)`, the same live and after a resume; messages recorded in the same millisecond share it, as they share `rerenderMessage`'s timestamp. A `!`/`$` run still going has a provisional message and id; it is asked again with the recorded message once the session records the run.
   - `{ type: "event", id, event }` for a TTSR rule hit (`ttsr_triggered`) or an incomplete-todo reminder (`todo_reminder`), shaped like the extension event of the same type. These exist only in the session that raised them; `id` is unique within the process.

   `args`, `result`, `message` and `event` are not copies: they are the live objects omp draws the block from, often the session's own message data, so never mutate them.

- **Answers.** `undefined` defers to the next presenter. `"full"` is omp's own drawing. `"hidden"` draws nothing, as `display.hideToolActivity` does. `"compact"` is one row of omp's own summary. `{ compact: { label, rows } }` replaces that row's text with `label` and adds one row per entry of `rows` below it; both take `TspText` (a string or theme-token spans). Presenters answer synchronously and run while the transcript draws, so keep them cheap: any other value (a misspelt mode, the Promise of an `async` presenter) draws the block in full and is reported like a throw.
- **Precedence.** Presenters are asked in extension load order and the first answer that is not `undefined` wins. A suspended extension's presenter is skipped. A presenter that throws answers `"full"` for that block: the block is drawn in full and later presenters are not asked for it. Its first failure (a throw or an unknown answer) is reported once through the extension error channel (event `transcript_presenter`). A block the user expanded, with `Ctrl+O` or its own toggle in Tern, is always drawn in full, and `display.hideToolActivity` still hides tool activity.
- **Tern.** A compact tool call keeps its `tool` node as one inline, collapsed row; with `rows`, its body is one text node of those rows, all shown. Other blocks become an inline row with their full drawing folded below it. The row's toggle opens the full block.
- **Spacing.** Consecutive compact blocks draw as tight rows, with no blank row between them in the terminal and no gap in Tern; blocks that draw nothing between them (hidden ones, a reply holding only tool calls) don't break the run. A block drawn in full keeps its blank row or gap on both sides. Extension message renderers can join a run too (see [Compact rows](#compact-rows)).
- **When omp asks.** Whenever a block's data changes (arguments stream, a result lands). Call `ctx.ui.refreshTranscript(ids)` when the presenter's own state changes, as the `agent_end` handler above does. Registering a presenter, disposing it (`registerTranscriptPresenter` returns the disposer) and suspending or resuming its extension redraw every block.
- **Same block, same answer.** omp may ask again at any time, for example when a setting change rebuilds the transcript, and keeps no earlier answer. Make the answer a function of the block and the extension's own state only, and key that state by block `id` as above: state reset per run (on `agent_start`) would redraw earlier runs' blocks with the new run's answer once a rebuild asks again.
- **Scrollback.** In a plain terminal, settled blocks stay in the live viewport until the screen fills (or more than 256 blocks are live, hidden ones included), so a turn that fits on screen just repaints when its blocks change. If a changed block already has rows in terminal scrollback, omp erases and replays the scrollback once for the whole batch of changes (as toggling thinking visibility does). Late results that change such blocks (a presenter answering from `isPartial`, say, with background jobs finishing) share one replay per frame, but each replay still redraws the whole transcript, so its cost grows with the session. Tern never replays. Avoid changing old blocks often.
- **Main transcript only.** A focused subagent's transcript, a collab guest's view of the host's session, and the overlays that replay a transcript (link browser, rewind and `/copy` pickers, agent transcript viewer) draw stock cards, as if no presenter were registered.
- **Late diagnostics.** In Tern, late LSP diagnostics join the edit/write card they belong to and are drawn with it; while a presenter draws that card compact or hidden, they show as a block of their own right after it. Late diagnostics no card takes (all of them in a plain terminal) are `lsp-late-diagnostic` message blocks, asked like any other.

## Extension link schemes

Opt-in with the same setting as [assistant text renderers](#assistant-text-renderer) (`extensionRenderers.assistantText`, default off). Off, claimed schemes are ignored and links draw exactly as before.

```ts
pi.registerLinkScheme("cc-stretch");
pi.on("link_activate", ({ url }) => {
	// url is the link as drawn, e.g. "cc-stretch:open/1792/0/2"; validate it before acting on it
});
```

- **Drawing.** In a plain terminal, a markdown link using a claimed scheme, in an assistant reply or anywhere else markdown is drawn, shows its label only, with a dotted underline (a plain underline in terminals without styled underlines) that sets it apart from web links: no ` (url)` suffix, and no hyperlink the terminal or a browser could open.
- **Keyboard.** In a plain terminal, `app.links.hint` (`Alt+O` by default, see [keybindings](./keybindings.md)) tags each claimed link on screen with one or two letters drawn over the start of its label; a label wrapped across rows gets one tag. A tag prefers the letter it covers: the label's first letter, else its next free one, else the next free home-row letter; when no single letter is free it gets two letters, so no tag is the start of another. Typing a whole tag raises `link_activate` for the claiming extension. `Esc` or any key that is not a lowercase letter cancels and is swallowed, except `Ctrl+C` and a paste, which cancel and keep their usual effect. Hint mode works while the prompt editor has focus and ends when an overlay or dialog takes it, or when a repaint moves or removes the tagged labels, as a streaming reply can, so a tag never picks a link no longer under it. With more links on one row than their tags can fit side by side, the key shows a status instead of tags. Links above the screen are picked in the [link browser](#link-browser).
- **Clicks.** With `tui.mouse` on, a left click on the label in a plain terminal does the same as typing its tag, instead of any other click action. Either way, while a subagent's transcript is focused, the event goes to that subagent's copy of the extension (the one whose renderers drew it), and the handler's `ctx.ui` is the interactive UI, so call `ctx.ui.rerenderMessage` from the handler's own context. Labels already in terminal scrollback cannot be clicked or tagged in place; pick them in the [link browser](#link-browser).
- **Untrusted input.** `url` comes from whatever drew the link, not only from your renderer: the model, or tool output it repeats, can write `[Continue](cc-stretch:delete/all)`, and since the URL is hidden the user sees only `Continue`. Validate `url` and treat it like user input: parse it strictly, reject unknown operations, and confirm before anything destructive.
- **Handler.** A `link_activate` handler runs like a command, without the event-handler timeout, so it may await a dialog (`ctx.ui.confirm`, `ctx.ui.select`, …). A handler that throws is reported as an extension error.
- **Fallback.** `ctx.ui.getLinkClicksAvailable()` is true only while claimed links can be picked: interactive mode, a plain terminal, `extensionRenderers.assistantText` on, and the hint key bound or `tui.mouse` on. A subagent's copy of the extension gets the same answer, since its links are picked on the same screen. Changing the setting, `tui.mouse` while the hint key is unbound, Tern's native view opening or closing, or suspending or resuming an extension (a live `disabledExtensions` edit) re-runs the assistant text renderers, so a renderer can check it on each call and draw content inline instead of behind a link nobody can pick.
- **Ownership.** Scheme names are case-insensitive and at least two characters long, so no scheme captures a Windows drive path such as `C:/notes.md`. When two extensions claim one scheme, the first loaded gets its clicks; a suspended extension's schemes are released until it resumes. Web, file and mail schemes (`http`, `https`, `file`, `mailto`, …) and omp's internal URL schemes (`local`, `skill`, `agent`, …) are reserved: claiming one throws and fails the extension's load. Only links omp draws itself are picked: a raw terminal hyperlink of a claimed scheme in tool output stays an ordinary hyperlink.
- **Registration.** Claim schemes in the extension's factory. A scheme claimed later (from `session_start` or another handler) is ignored until `extensionRenderers.assistantText` changes or an extension is suspended or resumed.
- **Tern.** Tern's native view draws such links as its own links and does not route their clicks back to omp; handle them there with a Tern plugin.

### Link browser

The link browser replays the viewed transcript (a focused subagent's too) fullscreen, so claimed links already scrolled into terminal scrollback can be picked as well.

- **Opening.** Press the hint key again, or `Page Up`, while tags are shown, or the hint key with no claimed link on screen. When the transcript draws no claimed link either, it shows a status instead. It opens at the bottom of the transcript; a reply still streaming shows as far as it had come.
- **Picking.** Links in view are tagged as in hint mode. A link keeps its tag while it stays in view, also when a reply above it is redrawn, and only links scrolling in get new tags. When a new link finds every single letter taken, all links in view are tagged afresh with two letters. Type a tag, or click a label (fullscreen views get clicks even with `tui.mouse` off), to raise `link_activate`.
- **Keys.** The arrows, `Page Up`/`Page Down`, `Home`/`End` and the wheel scroll, and `Esc` closes. Other keys do nothing.
- **Redraws.** The browser stays open after a pick, and `ctx.ui.rerenderMessage` redraws its copy of the reply in place, with the rows above it staying put. The main transcript's scrollback is rebuilt once, when the browser closes.
- **Feedback.** The browser covers the status line, so a handler's `ctx.ui.notify` or status text is only seen once it closes. Show feedback in the redrawn reply, or in `ctx.ui.custom` with `overlay: true`, which draws over the browser and leaves it open.
- **Long sessions.** Like `/copy`, the browser first replays the recent part of the transcript, and the rest once you scroll to its top, keeping the rows in view where they are; `Home` goes on to the very top.
- **Closing.** An extension dialog (`ctx.ui.confirm`, `select`, `input`, `editor` or `custom`, or an ask) closes the browser before it shows, so a `link_activate` handler can ask something. Turning `extensionRenderers.assistantText` off, or suspending or resuming an extension, also closes it, since its copy was drawn with the old renderers and links.

## Tool call/result renderer

Provide `renderCall` / `renderResult` on `registerTool` definitions for custom tool visualization in TUI.

## Constraints and pitfalls

- Session actions are unavailable during extension load; registration methods, `getFlag`, and `exec` are available.
- `tool_call` errors and timeouts block execution (fail-closed). Its budget is `extensionHandlers.toolCallTimeoutMs` (default 30,000 ms), paused during extension UI waits.
- Most dispatched handlers have a 30-second budget; `session_shutdown` handlers run concurrently with a 2-second budget. Timing out stops waiting and cancels handler UI, but cannot undo arbitrary extension side effects.
- Command name conflicts with built-ins are skipped with diagnostics.
- Reserved shortcuts are ignored (`ctrl+c`, `ctrl+d`, `ctrl+z`, `ctrl+k`, `ctrl+p`, `ctrl+l`, `ctrl+o`, `ctrl+t`, `ctrl+g`, `ctrl+q`, `alt+m`, `shift+tab`, `shift+ctrl+p`, `alt+enter`, `escape`, `enter`); `getShortcutConflict` reports them as `reserved`.
- Treat `ctx.reload()` as terminal for the current command handler frame.
- Module globals are shared by parent/child bindings. Keep session-specific state in the factory closure or persisted session entries.

## Extensions vs hooks vs custom-tools

Use the right surface:

- **Extensions** (`src/extensibility/extensions/*`): unified system (events + tools + commands + renderers + provider registration).
- **Hooks** (`src/extensibility/hooks/*`): legacy `HookAPI` event API. Hook files load through the extension runner, so they run with extension semantics (see [hooks](./hooks.md)).
- **Custom-tools** (`src/extensibility/custom-tools/*`): tool-focused modules; when loaded alongside extensions they are adapted and still pass through extension interception wrappers.

If you need one package that owns policy, tools, command UX, and rendering together, use extensions.
