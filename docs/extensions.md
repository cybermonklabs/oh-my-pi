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

Import host values from the package root, `@oh-my-pi/pi-coding-agent`, and UI from `@oh-my-pi/pi-tui` (nodes, JSX, signals). Both resolve to the host's own copy inside the omp binary. Deeper coding-agent paths also resolve, but they name internal files: when a file moves, a static import of it stops the whole extension from loading. `@oh-my-pi/pi-tui` is gone; an extension importing it does not load (see [Migrating from pi-tui](#migrating-from-pi-tui)). Besides the extension types and the theme service (`getThemeByName`, `onThemeChange`, …), the root exports these helpers:

- `formatKeyHint` and `formatKeyHints` for key hints
- `ansiSpans` to turn ANSI-styled text into `TspText` spans, such as a transcript presenter's `{ compact: { label, rows } }`
- `toolCommandCallName` to read the command word a `bash` call invokes, and `toolCommandDispatches` for the dispatch records on a bash result
- `unwrapHashlineHeaderPath` to turn a `[path#TAG]` write/edit target into its plain path
- `cfgExtensionTranscriptPresenters`, the handle of the `extensionRenderers.transcriptPresenters` setting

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
- `sendMessage`, `sendUserMessage`, `sendUserInput`, `appendEntry`, `exec`
- `agents.list()`, `agents.get(id)`, `agents.ensureLive(id, { parentSessionFile? })`, `agents.prompt(id, text, { deliverAs? })` — this session's own agent and the subagents below it, never those of another session in the same process. They throw while the factory runs. An agent is reported as `{ id, status, kind, sessionFile? }`; `id` is its name, or `<parent id>/<name>` when another agent already holds the name, and both forms are accepted. After `/new` or a session switch, a name means the agent of the current transcript before one of an earlier transcript.
  - `ensureLive` revives a parked agent, or a killed one (`aborted`), which nothing revives unasked. With `parentSessionFile` set to the session's current transcript (`ctx.sessionManager.getSessionFile()`), it also finds saved subagents this process has not met, such as those from before a restart; any other path is not scanned.
  - `prompt` revives the agent if needed and sends `text` as a user message: `steer` (default) enters a running turn, `followUp` waits for its end. An idle agent's `prompt` resolves when the turn it started ends.
  - Both reject, with the reason, when the agent is not visible to this session or cannot be revived, and `prompt` when the text did not reach the agent. An ACP session cannot revive a subagent saved by an earlier process.
- `getActiveTools`, `getAllTools`, `setActiveTools` — tool selection belongs to `pi`, not to handler contexts (`ctx` has no tool-selection methods). They throw while the factory runs and work from `session_start` on: every session, subagents included, activates its initial tools before `session_start`, so `pi.getActiveTools()` there returns the starting set and `await pi.setActiveTools(...)` there shapes what the model sees from the first turn (e.g. hide tools when `ctx.agent.kind === "sub"`).
- `getCommands`
- `getSessionName`, `setSessionName`
- `setModel`, `getThinkingLevel`, `setThinkingLevel` (`getThinkingLevel()` returns `undefined` when no concrete effort applies, e.g. a model limited to off/auto with `auto` selected — not only before the session is initialized)
- `getServiceTiers`, `setServiceTier`
- `registerProvider`, `unregisterProvider`, `supportsCatalogRule`
- `registerFileWriteFallback`, `registerFileDeleteFallback`
- `registerTodoBackend`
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

Provider `models` entries and rows returned by `fetchDynamicModels` accept the same `api`/`kind` pairs as `models.yml` (see [Models](./models.md)): a runner API such as `openai-images` implies its kind, so the model reaches the `image` role and [`media.image`](./tools/media.md) instead of registering as chat. A static `models` entry whose `kind` its api cannot serve fails `registerProvider`; such a `fetchDynamicModels` row is dropped with a logged warning.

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

#### Taking over a built-in provider

Four fields let an extension replace parts of an existing provider without redefining its models. The models keep their `api`, so option mapping, credentials, and catalog policy behave as before:

- `stream(model, context, options)`: handles every request to the provider's models instead of the built-in adapter for their api. `options` are already mapped for that api (for example `GoogleOptions`) and carry the provider's key.
- `generateImage(model, request, options)`: handles image generation for the provider's image models.
- `webSearch(params)`: runs the grounded search request for the provider's models. For a grounded model it runs wherever the provider has a credential, whatever api the model's grounding backend serves; a standalone engine (`web/*`) keeps the engine's own availability check. Labels still come from the backend.
- `discoverModels({ accounts, baseUrl, fetch })`: fetches the provider's model list in place of its built-in discovery request. It runs once with all signed-in accounts (a configured key counts as one account). Return `null` to keep the cached catalog. The built-in discovery still caches the rows, merges them, and applies policy.
- `rules`: KDL rule directives for every model of the provider, keyed by directive name, as a `provider "<id>" { … }` block would set them (`{ "requires-native-tools": true }`). Unknown directives and invalid values fail `registerProvider`. A runtime rule wins ties with a bundled rule but still loses to a more specific one, such as a model-scoped rule.
- `optionalRules`: like `rules`, but directives this omp version does not know are skipped, so an extension can use a new directive and still load on older versions. Versions without `optionalRules` ignore the whole field. Invalid values of known directives still fail, and `rules` wins where both name a directive.

`pi.supportsCatalogRule?.(name)` reports whether this omp version knows a directive, for extensions that need to act on the answer.

Entries in `models` can set `sideTurnCache` and `omitMaxOutputTokens` to override the matching rules for one model.

Requests with `options.oneOff` set (compaction and branch summaries, titles, commit messages) are standalone, even when `sessionId` names the live conversation. A provider backed by a stateful agent must answer them on a throwaway session, or they land in the user's conversation.

A provider backed by a stateful agent can set `"handoff-session": "live"` so threshold handoffs between turns run on the conversation's own `sessionId` with `toolChoice: "none"`, reading its warm cache. The backend must enforce `toolChoice: "none"`. Set it only if the backend treats each request's `context` as the truth. omp never includes the handoff turn in later requests, and may cancel it mid-reply, so the backend must compare `context` with the conversation it holds and rebuild when they differ.

```ts
pi.registerProvider("google-generative-ai", {
	stream: myGeminiStream,
	generateImage: myImageGenerator,
	rules: { "requires-native-tools": true },
});
```

These overrides last only while the registration is active. Unregistering the provider or unloading the extension restores the built-in behavior. Subagents in worker threads run these hooks on the main thread. Thread-local stream state, such as `providerSessionState`, stays in the worker.

#### Lending credentials

`credentials` adds OAuth logins that something else keeps fresh, such as a CLIProxyAPI server or a vault, to a provider's pool. They sit beside the logins omp stores or its auth broker serves and are selected, rotated, and rate-limited the same way:

```ts
pi.registerProvider("openai-codex", {
	credentials: {
		list: async () => [{ key: "team.json", credential: { access, expires, email, accountId } }],
		fetch: async key => readLogin(key), // current tokens, or null once the login is gone
		pollMs: 60_000,
	},
});
```

- omp never persists a lent login, never sends it to an auth broker, and never refreshes it: the row holds no refresh token. When its access token is within the provider's refresh window, or the provider rejects it, omp calls `fetch(key)` and uses the token returned. If the source fails, returns the same token, or returns an expired one, omp keeps an unexpired token in service and otherwise skips the login for a while. A source failure never disables a login.
- `list()` runs at registration, every `pollMs` (default 60 s), and on credential revalidation. Logins it stops listing leave the pool. A failed listing keeps the logins it listed before. Startup does not wait for the first listing, so a provider whose only logins are lent has none for the first moments, and a credential-scoped catalog such as `openai-codex` is only discovered once a login exists.
- `key` names the login within the source. Row ids derive from it, so session pins and rate-limit blocks survive re-lists. If the account behind a key can change, fill `accountId`, or `email` when the provider has no account ids: otherwise a new account looks like a new token, and `omp auth-gateway` can keep serving the old account's models until their cache expires.
- A lent login for an account omp already holds is hidden behind the stored one. Fill `email` and the provider's org or account fields the way its `/login` would, so the accounts match (`openai-codex`: `accountId` and `orgId` set to the ChatGPT account id; `anthropic`: `accountId`, `orgId` set to the organization UUID, `orgName`).
- Disabling a lent login, or logging out of its provider, hides it until its source lends a different access token. Its rate-limit blocks stay in memory.
- Usage for lent logins is probed from this machine, never through the broker; `omp usage` and the status line show them beside the broker's accounts.

Sources run on the main thread. Subagent workers use their logins through the main thread's credential pool.

Extension-registered providers (`registerProvider`) can supply `fetchDynamicModels` for runtime model discovery; these fetches are hard-bounded to a 15-second timeout (`RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS` in `model-provider-discovery.ts`) so a hung endpoint cannot stall discovery. A successful roster is cached for two hours before the next fetch; a failed or partial one is retried after five minutes.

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

### Todo backends (`registerTodoBackend`)

A todo backend copies the session's todo list into an external store: a task tracker, a file, a dashboard. omp keeps the list and its own `todo` tool, HUD, `/todo` and reminders. The backend the `todo.backend` setting names (default `native`: none) is handed the whole list after every change.

```ts
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerTodoBackend({
		id: "my-tracker",
		label: "My tracker",
		description: "Mirrors the todo list into my tracker",
		async replace(phases, ctx) {
			await tracker.sync(ctx.sessionManager.getSessionId(), phases);
		},
	});
}
```

- **What.** The whole list after every committed change to the main session's list, never an operation; tasks carry `content` and `status` only. While a call runs, later lists collapse into the newest. Two calls are skipped: an unchanged list for the backend that just took it, and an empty list while omp has not called a backend yet (`/new` does not start that over).
- **Sessions.** Key your store by `ctx.sessionManager.getSessionId()`, read before the first `await`. After `/new` the id is new and the empty list follows under it. Calls are not ordered against `session_*` events, and there is no per-session instance: release state on `session_shutdown`.
- **Failure.** `replace` cannot refuse a change and gets no abort signal. A throw, or no answer within the extension handler timeout, is reported as an extension error; omp's list stays as committed and the next change sends the whole list again. After a timeout that next call can start while the old one still runs: a late write must not overwrite a newer list. On exit omp waits for a call still running for as long as a `session_shutdown` handler may take.
- **Refusing a `todo` call (`apply`).** The main session's `todo` calls are asked before they commit, eval cells included; `/todo`, RPC, Cursor's built-in todo sync and subagents are not. Return `{ block: true, reason }` to refuse: the call fails as `Todo backend "<id>" did not accept this change: <reason>`, list unchanged; the reason is shown on one line (newlines become spaces, control sequences are removed). A throw is an extension error, like a timeout, and fails the call without refusing it. Writes in `apply` are tolerated; once `apply` settles (on exit at the latest), omp resyncs through `replace`, unchanged list or not. omp commits only on an in-time accept (about 10 s) of an unchanged list in the same session; any other outcome (refusal, throw, timeout, late answer, list, session or backend changed, abort) leaves the list unchanged. A call made or still deciding once the session is closing fails.
- **Selection.** `todo.backend` holds a registered `id` (letters, digits, `.`, `_`, `-`; `native` is reserved). A missing `replace` or an `apply` that is not a function throws at registration. When several extensions register the selected id, the first one loaded keeps it and the others are reported as extension errors. A selected id no enabled extension registers is reported once as an extension error (again if it is selected again after another id), and todos work as with `native`. A backend selected mid-session gets the list with the next change, or at once when picked in `/settings`.
- **Scope.** Main session only: subagents and `/tan` clones are not mirrored.
- **Settings.** `/settings` → Tools → Todos → "Todo Backend" lists `Native` and every backend an enabled extension registers, with its `label` (the `id` when omitted) and `description`. Both are optional; a blank one throws at registration.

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
- `deliverAs: "aside"` — injected at the next agent step boundary without interrupting the current tool batch, except that it ends a running interruptible `wait` (the wait returns "Wait interrupted by message." and its job keeps running); when idle it normally starts a turn regardless of `triggerTurn`. Plan mode or user-interrupt auto-resume suppression folds it into context instead
- `triggerTurn: true` — starts a turn when idle (also honored with `deliverAs: "nextTurn"`: idle prompts immediately; while streaming the queued message schedules an internal continuation)

When idle without `triggerTurn`, `sendMessage` appends the message without
starting a turn, with `deliverAs: "nextTurn"` too. The session announces a
`display: true` message with `message_start` and `message_end`, and a view draws
it from these events.
ACP clients can defer agent-initiated turns, in which case requests that would
start one are retained as hidden next-turn messages.

`pi.sendMessage` returns a promise that resolves once the message is delivered
(queued, appended or folded, and for a turn it starts, once that turn ends) and
rejects when the send fails. The host reports a failed send too, so a caller that
does not await it leaves no unhandled rejection. A send made from a
`session_start` or `resources_discover` handler is held until those handlers
return, so a handler can await it: it resolves once accepted, and only the host
reports how it ends.

`ctx.hasPendingMessages()` says whether a message still waits for its turn: a
queued steer or follow-up, an aside, another agent's message, a background
result, an MCP server's notification or late diagnostics. An idle session starts
a turn for one that waits, up to a second later, so that what arrives together
gets one turn. An extension that must not send a message twice checks
`ctx.isIdle()` and `ctx.hasPendingMessages()` together.
`ctx.hasQueuedMessages()` counts only the queued input (a steer, a follow-up, a
message for the next turn), for an extension that gives way to the user. An
abort ends the run it stops at once (`agent_end` without `willContinue`), also
when a waiting message gets the next turn.

No turn starts while `/new`, `/clear`, a session switch or a reload replaces the
conversation. A message that starts no turn is saved at once in the session that
is being left. A message that asks for a turn (`triggerTurn`, or `"aside"` while
idle) counts in `ctx.hasPendingMessages()` until the change ends. It then gets
its turn if its session goes on: after a reload, a refused `/new` or an undone
switch. If `/new`, `/clear` or a switch left that session, the message is dropped
with a warning in the log and is saved in neither session, so an extension that
must not lose it checks the session for it. `pi.sendUserMessage` rejects with
`PromptDroppedError` meanwhile. What a `session_switch` handler sends belongs to
the session that was opened and is delivered once the switch ends; the call does
not wait for that.

`pi.sendUserMessage(content, { deliverAs })` submits text/images without slash-command
or prompt-template expansion. Omit `deliverAs` to start a prompt when idle;
while streaming, omission queues a steer. Explicit `"steer"` or `"followUp"`
queues the prompt. When idle, the queue drain can start a turn with that input,
even after an extension message or a compaction summary. A deliberate user
interrupt still holds already-queued follow-ups until explicit input resumes
the session. `"aside"` injects at the next step boundary while a run is live
and starts a turn when idle. The message is recorded with `attribution: "user"` unless you pass
`attribution: "agent"`; use `"agent"` for text the extension generated or relayed
from another agent.

`pi.sendUserInput(text, { deliverAs, tag, origin })` runs text as if the user typed it, the way RPC mode runs a `prompt` command, and resolves with how it was handled:

- Extension `input` handlers run first, as for typed input (see "External input interception"), with `source: "extension"`; one that consumes the text, or leaves no text and no images, sends nothing → `{ handled: "command" }`, and text or images it substitutes are what the steps below dispatch.
- `/skill:<name>` is submitted as the user's skill prompt → `{ handled: "skill" }`.
- A built-in slash command with a headless handler (the set RPC and ACP run, e.g. `/jobs`, `/compact`, `/retry`) runs → `{ handled: "command", output?, agentInvoked? }`, where `output` is what it printed and `agentInvoked` is `true` when it started a turn without submitting a message, as `/retry` does; one that returns prompt text submits it → `{ handled: "prompt" }`. It reports through the host's own output and notification hooks, so what it prints also shows where typed output does (the TUI status line or report panel, an RPC `command_output` frame, an ACP message), and a rename or model change reaches an RPC or ACP client. In ACP, one sent before the client has been told about the session (from `session_start`, which runs before the `session/new` response) reports nothing to the client: the response and the first session updates carry the title, commands and config, and the output comes back only in the result. It finishes before the call resolves, including a provider-backed one such as `/compact` that RPC runs in the background for a typed `prompt`. A built-in only the interactive terminal runs (e.g. `/new`, `/resume`, `/quit`) sends nothing → `{ handled: "terminal-only" }`.
- Otherwise the text goes through the prompt flow: extension and custom commands run locally → `{ handled: "command" }`; plain text, templates, file slash commands and slash text that names no command (such as `/nosuch` or a path like `/var/log/app.log`) submit a user message, as typing them does → `{ handled: "prompt" }`.
- A host that does not wire the action answers `{ handled: "unavailable" }`, and so does the interactive TUI while the session is joined to a collab session as a guest, where extension-initiated turns are host-only; nothing is sent or run.

`deliverAs` picks how a submitted message queues while the agent is streaming (default steer, like Enter); an idle session starts a turn either way. `tag` is recorded on the message the input submits (the user message, or the skill prompt message) and so appears on its `message_start`/`message_end` events and in the session file, letting a bridge match the message to the input it forwarded. `origin: "outside"` says that the text comes from outside the session: from a person, or from a client that relays one. Leave it out for text the extension made itself. It is passed to the session with the input, as the CLI, print, RPC and ACP modes pass their clients' input, and changes nothing about how the input runs; nothing stores it, so a caller cannot read it back. `listUserInputBuiltinCommands()` (exported from `extensibility/extensions/send-user-input-handler`) lists the built-ins with a `terminalOnly` flag, for completion. SDK embedders that build their own `ExtensionActions` can wire the optional `sendUserInput` action with `sendSessionUserInput(session, text, options, host)` from the same module, where `host` is the `SlashCommandHost` (`slash-commands/types`) their own built-in dispatch uses; without one, a built-in's output only returns to the extension.

A prompt that an abort drops before admission still answers `{ handled: "prompt" }` (or `{ handled: "skill" }`), as typed input that loses its turn does; the session hands the text back to its drop handler as usual.

The input belongs to the session it was sent to. When `/new` or a switch to another session replaces that session while the input waits (an `input` handler still holds it, its skill file is still being read, or it waits for a plugin reload or a project move), the call rejects with `The session changed while processing extension input.`: no later `input` handler sees the input, and it runs in neither session. This holds also when the session it was sent to is opened again before the input goes on, or when a switch that started rolls back. Input that arrives while the session is being replaced, reloaded or closed rejects the same way.

Print mode's `--max-time` also covers extension startup. When it passes before startup and the sends made during it end, the run fails, and a `pi.sendUserInput` call made during startup that has not run yet rejects instead of running, even when a handler kept the process busy past the deadline.

Tagged input waiting in the queue is never handed back as editable text, since the editor and RPC clients carry only text and the tag would be lost. It still shows as a queue chip, but Alt+Up steps over it and RPC `remove_queued_message` does not match it, so it stays queued and is delivered with its tag. When the person interrupts (Esc, or RPC `abort_and_restore_queue`), the abort records it in the transcript without starting a turn, tag included, so the bridge can still match it.

`ctx.withdrawQueued(tags, { forInterrupt })` takes tagged input back before the model gets it: what `pi.sendUserInput` sent, and `pi.sendMessage` cards. It finds input that waits in the steering or follow-up queue or as an aside, that a session switch or an IRC wake holds, that waits for a plugin reload, and that a busy session is still preparing for a queue. The hidden notices queued with an input leave with it. The answer is synchronous:

- `withdrawn` lists each removed input: its `tag`, its `queue` (`steering`, `followUp`, `aside` or `nextTurn`), the `state` it was in, its `message` (absent while it was still being prepared) and its `companions`. It will not reach the transcript, and no turn starts for it.
- `taken` lists the tags a run already holds: input that opened the run, and input the run took from a queue and has not recorded yet. Input the transcript already has is in neither list, like a tag that names nothing.

With `forInterrupt: true`, input a run took from a queue but has not recorded is withdrawn too. Use it only when you call `ctx.abort()` in the same synchronous turn, since the running request may already carry that input. Input that opened the run, and live steering already sent to the provider, stay `taken`. A `pi.sendUserInput` call whose input is withdrawn while it is being prepared resolves with `{ handled: "withdrawn" }`. The member is absent when the host does not wire it.

A tagged `pi.sendMessage` card can be withdrawn at every point before a run has it. Its `state` is `admitting` from the send until it enters a queue, joins the transcript or its own run starts: while startup or a plugin reload holds it, while its pictures or its turn are prepared, and while it waits for a compaction. So a card sent to an idle session can be withdrawn too, until its run starts. A card that asked for a turn waits in the `aside` queue while `/new`, `/clear`, a session switch or a reload replaces the conversation, and when one of these or `/compact` ended the setup of its turn. The `nextTurn` queue holds cards sent with `deliverAs: "nextTurn"` and cards that an ACP session keeps for its client's next turn. A withdrawal ends the setup of the turn that only this card asked for. Other cards that waited for the same turn stay queued: they get a turn if one of them asked for it and no abort follows, and wait for the next prompt otherwise. A withdrawal does not undo what already ran for the card, such as a `before_agent_start` handler or a picture description.

While another prompt is being prepared, two waiting cards are out of reach. A card that this prompt took from the `nextTurn` queue is `taken`, and when the prompt ends before its run starts (on Esc, for example), the card returns to the queue and goes with the next prompt. An aside that the prompt added to the transcript is in neither list, although no request holds it yet.

A tagged input has its effects only when it reaches the transcript, or, when it opens a run itself, when that run starts. A withdrawn input, or one whose run never starts, leaves none. Then its turn budget (such as `+500k`) begins, it counts as the person's turn (it ends an interrupt's hold on automatic resumes and answers a refused plan), the model aliases it mentions (a skill's arguments included) are published, and the eval preludes it mentions are switched on. While it waits, its aliases are reserved under their names and announced with it. A reserved name is the next one free when the input arrives and does not change, so it can differ from the name the alias would get alone: an input that reserved `m2` while an earlier one held `m1` keeps `m2` when the earlier one is withdrawn. A budget from an earlier input that reaches the transcript later does not replace one that a later input already began. A tagged follow-up sent after an interrupt can still start a turn, and takes the older follow-ups the interrupt held with it. `chillax` is an exception: it applies when a queued input is taken for delivery, before it reaches the transcript, so it stays in effect when `forInterrupt` withdraws that input.

Payloads passed to `pi.sendMessage` are normalized before delivery
(`normalizeCustomMessagePayload` in `packages/coding-agent/src/session/transcript/messages.ts`,
re-exported by `session/messages.ts`): non-object payloads are coerced to string
content under the default custom type, missing `customType`/`attribution` fields
are defaulted, and invalid content collapses to an empty string.

Set `tag` on the payload to match the message later. It is recorded on the
message, so it appears on its `message_start`/`message_end` events and on its
`custom_message` entry, and `ctx.withdrawQueued([tag])` takes the message back
while it waits. Older versions of omp drop the field: check
`ctx.withdrawsQueuedCards` before you rely on it. A message with
`excludeFromContext` keeps its tag but is never withdrawn, since it never
reaches the model.

Set `excludeFromContext: true` on the payload for a row that is drawn and saved
but never sent to the model, like a `!!` bash run: per-turn stats or status
lines. The flag is persisted on the `custom_message` entry, so the row stays out
of context after resume, compaction and branch summaries. Such a row never
starts or extends a turn: `triggerTurn` and `"aside"` are ignored. Sent while a
run is live, it is queued like a `!!` bash row and drawn and saved when the run
ends or the next prompt starts; a `/new` or session switch that interrupts the
run saves it to the session being left. Like `!!` and `$$` runs, it leaves a
shown composer prediction in place and does not hold back a queued follow-up,
since the model's view is unchanged.

## 2) Handler context (`ExtensionContext`)

Handlers and tool `execute` receive `ctx` with:

- `ui`
- `mode`: `"tui" | "rpc" | "json" | "print"`; ACP uses `"rpc"`. Check `"tui"` before using terminal-only components
- `getApprovalMode()` returns the effective session mode without waiting for an approval prompt. For example, `--yolo --approval-mode write` returns `yolo` because `autoApprove` takes precedence. ACP sessions report `always-ask` in place of the default `yolo`, because the client is asked before `bash` commands and file deletes or moves; other tools still run as in `yolo`. Choosing `yolo` explicitly turns that off. Without a session it returns `undefined`. Use it for status displays, not to predict whether OMP will allow a particular call.
- `hasUI`: whether this runner has a non-no-op UI context, not whether every UI method is supported
- `cwd`
- `sessionManager` (read-only)
- `modelRegistry`, `model`
- `models` (read-only model query — see below)
- `localProtocolOptions` (optional calling-session `local://` root mapping for external tool bridges)
- `getContextUsage()`
- `getContextBreakdown()` resolves to the session's context-usage breakdown, the same one the status line and the ACP `/context` report read: `categories` (a fixed-order array of `{ id, label, tokens }`, with ids `systemPrompt`, `systemTools`, `systemContext`, `instructionFiles`, `skills` and `messages`, whose `tokens` sum to `usedTokens`), `usedTokens`, `freeTokens`, `autoCompactBufferTokens`, `contextWindow`, `thresholdTokens` and `snapcompact` (estimated wire savings, set only while a `snapcompact.*` setting is enabled and the estimate succeeds), or `undefined` when the host has no session. The interactive `/context` viewer derives a finer split from the same data, so treat these six categories as the coarse split, not what that viewer displays. Each call re-estimates those savings over the system prompt and message list on a worker thread, so await it on a timer rather than per frame when snapcompact is on
- `getAsyncJobSnapshot()` returns the current session's read-only async-job snapshot, or `null` when no session owns the context; a running task job carries `completionPercent` (0–100), the subagent's latest self-estimate from `task.completionProbe`, once it reports one
- `cancelAsyncJob(id)` cancels a running async job (e.g. a background `task` worker) this session owns, like `/jobs kill <id>`; returns `false` when the session owns no running job by that id. To stop them all, loop over `getAsyncJobSnapshot()?.running`
- `pendingWork()` reports whether the session has an active turn or continuation or a job result still waiting to be delivered (`turnRunning`), how many background jobs are running (`backgroundJobs`), and the earliest `ctx.setTimeout` or `ctx.setInterval` deadline as an ISO 8601 timestamp (or `null`). The top-level session, which owns the async job manager, counts every agent's running jobs and pending job results, its subagents' included; a subagent's session counts only its own. It does not inspect raw JavaScript timers.
- `compact(instructionsOrOptions?)`: accepts summary focus text or `CompactOptions`, including one-off `mode: "soft" | "remote" | "snapcompact"`, `onComplete`, `onError`, and `suppressContinuation`
- `isIdle()`, `hasPendingMessages()`, `hasQueuedMessages()`, `withdrawQueued()`, `abort()`
- `withdrawsQueuedCards`: `true` where `withdrawQueued` also takes a `pi.sendMessage` card by its `tag`, and `undefined` elsewhere, also in older versions that have `withdrawQueued`
- `shutdown()`
- `resolvePlanReview(reviewId, choice, input?)`: answer the open interactive plan review; returns `false` when the review or choice is unavailable (with `input.role`, availability is judged on that tier, so `keep` can be accepted for a larger-context tier the slider is not on), `refine` requires non-empty `input.feedback`, and on approvals (`execute`, `compact`, `keep`) `input.role` may name a tier from the event's `tiers` to pick the execution model (an unknown role, or a `role` on any other choice, returns `false`)
- `getPendingPlanReview()`: the open interactive plan review still awaiting an answer, in the `plan_review_requested` shape with `options` re-measured for the tier currently selected in the slider, or `undefined`; use it to answer a review that opened before the extension loaded or reconnected
- `resolveToolApproval(approvalId, answer, input?)`: answer the pending tool approval whose `tool_approval_requested` event carried `approvalId` (`"once" | "session" | "deny" | { grant, always }`, as in the approval dialog); the host's dialog closes and notes that an extension answered. `input.reason` says why. Returns `false` when the call is not pending (unknown, already answered, aborted, or not `answerable`) or the prompt does not offer the answer
- `getPendingToolApprovals()`: approvals still awaiting an answer, oldest first, in the `tool_approval_requested` shape, with the call's live `signal`
- `openPlanReview()`: open the interactive plan review on the newest plan file, like `/plan-review`; resolves `true` once a review awaits an answer, without waiting for a choice. An already-open review is kept rather than replaced. Unlike `/plan-review` it never aborts work: it resolves `false`, silently, while the agent is streaming or compacting, when plan mode is inactive, or when no non-empty plan file exists
- `sessionModes` (interactive TUI sessions only; `undefined` in print, JSON, RPC, ACP, and subagents): direct control of the built-in plan, vibe, goal, and loop modes without slash commands or dialogs. `getState()` returns a detached snapshot (`plan`/`vibe`: `inactive | active`, `goal`/`loop`: `inactive | active | paused`, plus the plan file and goal objective/budget), so an extension that loaded late can read the current state. `set(request)` runs one explicit transition: `{ mode: "plan" | "vibe", action: "enter" | "exit" }`, `{ mode: "goal", action: "enter", objective, tokenBudget? }`, `{ mode: "goal", action: "pause" | "resume" | "drop" }`, `{ mode: "loop", action: "enter", prompt?, limit?, condition? }`, or `{ mode: "loop", action: "exit" }`. Requesting a state that already holds returns `{ ok: true, changed: false }`. Refusals return `{ ok: false, code, message, state }` with `code` `busy` (a turn, compaction, or another mode transition is running; the session is still restoring its saved modes, as during `session_start` or a session switch; or a completed goal is still being torn down), `conflict` (another mode blocks it, as with the slash commands), `disabled` (`extensionHandlers.modeControl` off, or `plan.enabled` / `goal.enabled` off), or `invalid_request`. No transition submits a prompt — send one separately; goal continuation and loop repetition start once the next turn ends. Loop `prompt` is the text repeated after each turn (without it, the user's next typed prompt); on an active loop it replaces that text, and `enter` on a paused loop resumes it. Plan `exit` leaves plan mode fully, restoring tools and model, without approving the plan or deleting its draft. Setting `extensionHandlers.modeControl: false` refuses every `set()` while `getState()` and `mode_changed` keep working.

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
- `skills` — the session's skills, read-only and live (reflects skill reloads and re-pointing); skills hidden from the listing are included
- `hideSkill(name)` / `unhideSkill(name)` — hide a skill (exact name) from the system prompt's `<skills>` listing and from the skill notices, for this session only (never persisted). A hidden skill stays loadable: `/skill:<name>` and `skill://<name>` keep working. Subagents spawned afterwards see it hidden too. Before the first message the system prompt is rebuilt at once; mid-session the prompt stays byte-stable (provider cache intact) until its next rebuild, and a skill shown again is announced by the skill notice
- `isProjectTrusted()` — always `true`; OMP does not ask for per-directory trust before loading project inputs
- `agent` — the agent this session runs: `{ kind: "main" | "sub", id, name, depth, parentId? }`. Always populated, on every context (event handlers including `tool_call`/`tool_result`, commands, tool `execute`) in every session: main, task subagents, eval agents, `/tan` clones, and revived subagents, so a deny-by-default `tool_call` gate on `ctx.agent.kind` is supported. Factories are rebound to every subagent session (task tool, eval `agent()`, `/tan` clones), so a handler can check `ctx.agent.kind === "sub"` or the lowercased agent definition `name` (for example `"explore"`) to act only in subagents. Use `kind`, not `depth`: `depth` counts `task` nesting only, so `/tan` clones are subagents at depth 0 and report `name: "sub"`. An advisor's own tool calls reach the session's `tool_call`/`tool_result` handlers with `{ kind: "sub", id: "advisor", name: "advisor", depth: 0, parentId }`, so `kind === "main"` also excludes advisor activity
- `runEphemeralTurn(...)` (optional; see below)
- `startLive(...)` (optional; interactive mode only; see below)
- `startAsyncJob(label, run, options?)` (optional; absent without a session job manager; see below)
- `startAgent(spec, run)` (optional; absent without a session job manager; see below)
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

For example, a Synadia/NATS bridge can answer another agent's question from the local context and stream the response back without injecting a live user message. **A side turn sends the current conversation snapshot to the configured model provider and returns its answer to the calling extension.** Bridge extensions must obtain user consent where appropriate, authenticate and authorize callers, and audit every remote request before using this API. Agent-to-agent consultation extensions can set `maxTokens` and a serialized, post-transform `maxContextBytes` cap (measured after secret obfuscation) before inference. Transports that omit or overwrite caller output-token limits, including Codex Responses, Cursor, GitLab Duo Workflow, and Ollama Cloud discovery models, reject `maxTokens` before inference instead of silently starting an uncapped request. A requested cap disables optional budget thinking, since those transports may otherwise raise the wire limit to fit a thinking budget; models that require budget thinking reject the cap. `tools: false` also rejects before inference on Cursor, whose transport exposes native tools independently of the supplied tool catalog. Both caps must be positive safe integers. Omit `maxTokens` only when an uncapped turn is acceptable, or choose an API that supports output limits. The extension owns transport, access controls, request limits, and cancellation (including shutdown); this API adds no network dependency. `onTextDelta` may return a promise: delivery is awaited in order, including the final flush, and a delivery error rejects the side turn and aborts the provider request instead of leaving it streaming.

Hooks may start a side turn, including from delayed callbacks. Two cases reject the call. `context`, `before_provider_request`, and `after_provider_response` hooks reached _within_ a running side turn reject a nested `runEphemeralTurn` call, which bounds recursion; the caller's `onTextDelta` runs outside that guard. A hook reached inside a guarded request (a remote compaction attempt, or a guarded side request or cache refresh) gets `GuardedEphemeralTurnError` before a side turn starts, because the side turn would send that request's history outside its send policy; the same hook in an ordinary turn starts its side turn as usual. Side turns inherit the active event-handler signal (only while that handler is still running) and, for registered tools, the tool invocation’s abort signal. An explicit `options.signal` is combined with those signals; it does not replace them. `maxContextBytes` is checked before `before_provider_request` hooks run; a hook that replaces the payload is not re-measured.

Tool calls are always discarded rather than executed. Pass `tools: false` to remove tool definitions after context transforms and set `toolChoice: "none"` at the provider boundary. Omitting it preserves `/btw`'s tool catalog for prompt-cache reuse; disabling it may reduce cache hits. Bedrock Converse rejects tool opt-out if the transformed history still contains tool calls or results. Existing context/provider hooks still run. It is not a sandbox or a guarantee that arbitrary extension hooks have no side effects. Model inference consumes the configured provider's resources. `dedupeReply` defaults to `true`, collapses runs of more than three identical lines, and caps the returned reply at 4 KiB. Set it to `false` to disable those transformations; `replyText` is still trimmed. Callers should use `replyText` for the final result.

Use `history` only for detached prior side-turn messages; it is cloned with `structuredClone`, so pass cloneable message data. A `conversationKey` keeps related side turns on one provider lineage. Rotate it after cancellation or failure before retrying. A side turn also rejects with a retryable error if its session or exact model instance changes before dispatch; callers should retry from a new current-context snapshot rather than reuse the old one.

### Agent-visible jobs (`ctx.startAsyncJob`)

`ctx.startAsyncJob(label, run, options?)` runs `run` as a background job of the session's agent (also when called from an advisor's tool hooks) and returns its job id at once. The job is listed by `wait`, `proc://` and the job list like a native background job. Cancelling it (`cancel`, the job list, `ctx.cancelAsyncJob`) aborts `signal`; the string `run` resolves to is delivered to the agent as the job's result, and a rejection fails the job with its message. A result or message larger than `tools.artifactSpillThreshold` (50 KB by default) keeps its head and tail and links the full text, saved as a session artifact, as a `bash` result does.

```ts
const jobId = ctx.startAsyncJob?.(
	"remote build",
	async ({ signal, isShutdown, reportProgress }) => {
		const build = await queue.submit(target, { signal });
		for await (const line of build.log()) await reportProgress(line);
		return await build.summary();
	},
	{ intent: "Build the release on the build farm" },
);
```

`options.intent` is the one-line purpose job views show next to the label. The label and intent are each stripped of terminal escapes, collapsed to one line, and cut to 120 characters. `reportProgress(text)` replaces the job's progress text, which job views show as its output while it runs; only its last 50 KB (at most 3000 lines) is kept. `signal` also aborts when the session ends; `isShutdown()` is then `true`, so work running elsewhere can be left to finish rather than cancelled. `startAsyncJob` throws when the session's running-job limit (`async.maxJobs`) is reached. Jobs are not persisted: they end with the session.

### Agents that run elsewhere (`ctx.startAgent`)

`ctx.startAgent(spec, run)` shows an agent the extension drives elsewhere (a remote host, a job queue, another harness) as a subagent of the session's agent, the way a background `task` spawn is shown. It resolves with `{ id, jobId, close }` once the agent is registered.

```ts
const { id } = await ctx.startAgent!(
	{
		name: "RemoteReviewer",
		agent: "reviewer",
		description: "Review PR 42 on the review farm",
		task: "Review PR 42",
		model: "remote/review-model",
		onMessage: ({ from, text }) => farm.steer(runId, `${from}: ${text}`),
	},
	async ({ signal, isShutdown, append, setActivity }) => {
		const run = await farm.start(runId, { signal });
		for await (const event of run.events()) {
			if (event.message) append(event.message); // user, assistant and tool-result messages
			if (event.activity) setActivity(event.activity);
		}
		return await run.report();
	},
);
```

- It is listed in the roster, the Agent Hub, the tray, the subagent HUD and RPC subagent channels; a `task` job tracks each turn, so `wait` blocks on it and `cancel`, `proc://<id>/kill`, the Agent Hub or tray kill and RPC `cancel_subagent` abort `signal`. It has no local session: opening it (Agent Hub Enter, the tray, the HUD) shows its transcript. The tray offers Kill for it but no Stop turn, since its turn cannot be stopped without ending the agent; a stop request from a host that still draws Stop turn shows a warning and leaves it running.
- omp keeps its transcript from the messages `run` appends, beside the session's other subagent transcripts. `agent://<id>`, `history://<id>`, the Agent Hub transcript view and RPC `get_subagent_messages` read it during and after the run, and after a restart. Tokens, requests, cost, tool counts and active time in its progress come from the appended assistant messages and its turns.
- `run`'s string is its result, written to `agent://<id>` and delivered to the agent; a rejection fails it. Both are capped like `startAsyncJob`'s. `run` should honour `signal`; a turn ends at its abort either way, and a late result is dropped.
- Messages sent while a turn runs reach `spec.onMessage`: from agents (`write agent://<id>`, peer messaging, with `broadcast: true` for a main-agent broadcast) and from the operator (Agent Hub chat, the tray composer, collab chat, RPC `steer_subagent`, with `from: "user"` and `operator: true`). Throwing there fails that send with the error; without `onMessage` the agent refuses direct messages mid-turn. A broadcast it cannot take (no `onMessage`, or between turns) is dropped rather than reported as failed. The agent cannot message back: its results reach its owner as job results, and a peer `wait`ing on a reply from it is told so.
- omp records what the operator types to it as a user message in its transcript; set `spec.recordOperatorMessages: false` when the remote side echoes those into what `run` appends. Messages from other agents are not recorded; `append` them if the remote side does not.
- Without `spec.onFollowUp`, the agent is parked once `run` settles: its transcript stays readable, but it cannot be revived or messaged. Start a new agent to continue.
- With `spec.onFollowUp(message, turn)`, a turn that completes or fails leaves the agent idle, with no timeout. A direct or operator message to an idle agent starts the next turn: a new `task` job running `onFollowUp`, appending to the same transcript and delivering its result to the owner like the first. A message sent while a turn is ending is refused with a retry hint. RPC `steer_subagent`, like for local subagents, reaches only a running turn.
- `close()` ends the agent for good, parked rather than killed, for when its remote side is gone or done: a running turn is cancelled (its result dropped), an idle agent stops taking messages.
- Any other cancel or kill ends it as `aborted`. When the top-level session ends, a running turn's `signal` aborts with `isShutdown()` `true` and the agent, running or idle, is parked without a kill. When a subagent's session ends (its run finished or it was killed), its extension's running turns are cancelled like its other jobs and end `aborted`, while idle ones are parked. If the extension runs in a subagent worker that dies, its agents are parked (or aborted without a transcript).
- `name` is cleaned and made unique like a `task` subagent's name; `agent` (the type label beside the name), `description` and `model` are display-only and cut to one line (a model named by appended assistant messages replaces `model`).

`startAgent` rejects, leaving nothing registered, when the session's running-job limit is reached.

### Live voice on your own peer (`ctx.startLive`)

Start a `/live` session whose audio runs on a WebRTC peer the extension owns, for example a browser on a phone, instead of the host's microphone and speakers. omp keeps everything else: signaling (Codex with the session's OpenAI Codex sign-in, Stencil Cloud with the Stencil account, or [OpenAI's API](./rpc.md#openais-api) with the `openai` provider's key, per `live.provider`, or the [custom live endpoint](./rpc.md#custom-live-endpoint) when `live.endpoint` is set), the bundled live prompt, delegations into this session as ordinary turns, and transcripts. The TUI shows its live visualizer, and `/live` or the stop key ends the call.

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

omp has no media peer for these calls, so it cannot tell when yours goes away. Call `live.stop()` when the peer disconnects (`connectionstatechange` to `failed` or `closed`, or your relay socket closing); otherwise the call stays open and the TUI keeps the live visualizer up. `live.idleStopMinutes` does not end these calls, because omp cannot hear your peer's playback.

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

`ctx.models` picks and compares models the same way core does. Its one write, `recordFailure`, switches nothing:

- `list()` — authenticated models available this session.
- `current()` — the model serving the session (read lazily, so it reflects `/model` switches): the one it asked for, or a [fallback](./non-compaction-retry-policy.md#the-model-that-serves-a-run) of it.
- `resolve(spec)` — a model string (`provider/id`, bare id) or role alias (`@slow`, a configured role) → `Model`, honoring the same settings-backed aliases and match preferences as `--model`. Returns `undefined` when nothing matches.
- `family(model)` — an opaque lineage token for "same family?" checks (Claude point releases share a token; Claude and GPT differ). Compare it; don't persist it (the vocabulary tracks new releases).
- `recordFailure(model, { reason, untilMs? })` — records a failure Oh My Pi did not classify itself, for example a content filter that ended a reply after it sent text. The model cools until `untilMs`, else for as long as `reason` reads as (5 minutes when it names no known limit); a longer [cooldown](./non-compaction-retry-policy.md#cooldowns) it already has stands. The session's next run then goes to the next model of its chain, and back once the cooldown ends. Returns the cooldown's end (epoch ms).
- `cooldownUntil(model)` — when the cooldown that keeps requests off `model` ends, or `undefined` while none runs. A direct `completeSimple` to the model meanwhile [sends nothing](./non-compaction-retry-policy.md#cooldowns) and answers with an error reply.

```ts
// Pick a model from a different family than the current one (e.g. a cross-family reviewer).
const current = ctx.models.current();
const contrasting = ctx.models.list().find(m => current && ctx.models.family(m) !== ctx.models.family(current));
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
- `session_clear`
- `session_before_branch` / `session_branch`
- `session_before_compact` / `session.compacting` / `session_compact`
- `session_before_tree` / `session_tree`
- `session_before_shutdown` / `session_shutdown`

In the interactive TUI, an extension whose factory registers no providers,
shortcuts, composer shapes, or file fallbacks is loaded after the composer
accepts input, once a previous launch has recorded that about its current
source. Its `session_start` still runs (it is delivered when the extension
binds), and the first submitted message and every model turn wait until it is
loaded, so its tools, commands, and `input`/`before_agent_start` hooks apply from
the first request. Events emitted before it binds are not replayed. Resumed
sessions, `--tools`, and launches with flags omp does not recognize load every
extension before the session starts.

`session_clear` receives `{ type: "session_clear" }` after a successful in-place
context reset (`/clear` or `AgentSession.resetSessionContext()`), including an
empty clear. Handlers are awaited before the reset returns and can invalidate
caches of instructions already injected into model context. The session id,
file, and persisted history are unchanged; this is not `session_switch` and
cannot cancel the reset. A busy/rejected reset emits no event.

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
- `session_before_shutdown` → `{ cancel?: boolean }`

Pre-events are gates: handlers may ask the operator before deciding, so time spent awaiting a host dialog (`ctx.ui.select`, `confirm`, `input`, `askDialog`, `formDialog`, `declinableFormDialog`, `approve`, `editor`, a presented `custom` component) does not count against the 30-second handler budget. The `signal` on `session_before_compact` and `session_before_tree` is cooperative: pass it to your own work, but the operation still waits for your handler. The `signal` on `session_before_shutdown` releases the close: on abort the host stops waiting, closes your pending dialogs, and ignores a late result.

`session_before_branch` and `session_branch` carry `reason`, which decides what `session_before_branch.entryId` means. For `"branch"` (`branch(entryId)`, `/branch`) it is the user message being rewound: it and everything after it are dropped. For `"fork"` (`AgentSession.fork(entryId)`, RPC `fork` with an `entryId`) and `"btw"` (`/btw` promotion) it is the last entry kept in the new session.

#### Closing the session

`session_before_shutdown` asks extensions before the operator ends the session through a close that can still be refused: in the interactive TUI that is `/exit`, `/quit`, Ctrl+D on an empty editor, double Ctrl+C, and quitting from the session selector. It runs before anything is stopped, while extension UI is available, and fires again on each attempt. Forced closes never emit it: fatal workspace errors, `ctx.shutdown()`, OS signals, restart, and RPC/ACP/print/SDK/subagent disposal.

The first `{ cancel: true }` keeps the session open. Errors, timeouts, and aborts let the close proceed. The event's `signal` aborts when the close stops waiting: another close request (a further `/exit` or Ctrl+D, a fatal close), an OS signal, or the UI stopping. A cancel delivered after that is ignored. The operator's dialog keys are unchanged; dismissing a prompt resolves it as `undefined`, which closes normally.

A `ctx.shutdown()` request that arrives during the prompt is not cancelled with the operator's quit; it still closes the session at the next settled boundary.

```ts
pi.on("session_before_shutdown", async (event, ctx) => {
	const outcome = await ctx.ui.input("Did this session reach its goal?");
	if (event.signal.aborted || outcome === undefined) return;
	pi.appendEntry("session-outcome", { outcome });
});
```

Cancellation stops the host from waiting but cannot stop extension code or undo its side effects; check `signal` before persisting late results. `appendEntry` follows normal session persistence, so it does not force an empty session onto disk.

`session_shutdown` is unchanged: a notification-only teardown event with concurrent handlers and a 2-second budget. Ask questions in `session_before_shutdown`, not there.

### Prompt and turn lifecycle

- `input`
- `before_agent_start`
- `before_provider_request` — receives `{ payload }`; return the replacement payload itself (not `{ payload }`). Handlers chain. Provider transports must invoke `onPayload`; `devin-agent` does not. Extensions run with the host's trust: during a guarded compaction or cache refresh this hook may see guarded history and run arbitrary code. The host applies the request's send policy and image publication limits to the payload it returns, and a new provider-file upload requires admission. Calling `ctx.runEphemeralTurn` from this hook in a guarded request throws `GuardedEphemeralTurnError` before it starts a side turn.
- `after_provider_response` — notification before response-body consumption: `{ status, headers, requestId?, metadata?, credentialId? }`. When known, `credentialId` identifies the stored credential that signed the request. Provider request/response handlers receive the model used for that request in `ctx.model`.
- `context` — receives conversation messages and may return `{ messages }`; replacements chain without rewriting persisted history. Extensions run with the host's trust: during a guarded compaction or cache refresh this hook may see guarded history and run arbitrary code. The host applies the request's send policy and image publication limits to the messages it returns, and a new provider-file upload requires admission. Calling `ctx.runEphemeralTurn` from this hook in a guarded request throws `GuardedEphemeralTurnError` before it starts a side turn.
- `agent_start` / `agent_end` — agent loop lifecycle notification; `agent_end` remains notification-only.
  For extensions, `agent_end.messages` contains the active session context at the loop's end, not just
  the messages produced by that loop. Earlier messages can appear again in later notifications;
  compaction or branch changes can change which messages remain in that context. Track processed
  message IDs when an action should happen once per message, rather than treating this array as a delta.
- `session_stop` — main-session stop hook, awaited once at each end of a run, before its final `agent_end`. A run that an abort (`Esc`, `ctx.abort()`), a session change or a shutdown ends runs none. While a background job, a scheduled follow-up or a newer prompt that overtook the turn's end can still go on with the run, the handlers wait for the end of that turn; where it never starts (the job is cancelled, for example), they run then. Input that waited in the queue is a turn of its own, with its own end. Advisory `{ continue: true, additionalContext }` requests are capped at 8 continuations. Explicit `{ decision: "block", reason }` refusals take precedence over advisory requests, do not consume that allowance, and remain blocking until the hook allows completion or the operator interrupts. A refusal without a reason receives a diagnostic continuation rather than permission to finish. It also runs when no automatic compaction method could compact a context over its limit (the provider refused the summary, for example); a continuation then sends the full context again. Where the host must stop, every handler runs once, but neither `continue` nor `block` starts another turn: after a successful `yield`, an abort that the provider sent, an error that leaves a tool call open, a failed check after the turn, a stop of the model router, a compaction that ran and freed too little, or a run that ended with no reply (`last_assistant_message` is then absent). `messages` is the history as it stands at the end, a compaction after the turn included. This event never fires for task/subagent sessions.
- `cache_warming_decision` — fired before each prompt-cache warming decision with the warmer's economics: `method` (`"prewarm"` for a `max_tokens: 0` pre-warm, `"replay"` for a replay capped at 16 output tokens on Responses and one on Messages or Converse; absent when the request cannot be refreshed), `warmCost` (a cache read of the prompt, plus the expected billed output for a replay), `missCost` (re-writing the prompt instead of reading it), `compactCost` (bridging the wait with compaction; absent when compaction is not an option), `spentCost` (refresh spend since the last real request), `continuationProbability`, and `action` (`"warm"`, `"compact"`, or `"stop"`). Return `{ action }` to override; the last handler returning an action wins, handler failures or answers slower than 2 seconds leave the warmer's decision standing, and so does an override the warmer cannot carry out (`"warm"` without a `method`, `"compact"` without `compactCost` or later than a minute before the entry expires). A `"stop"` override ends warming until the next real request. The main agent loop warms in any mode and task subagents up to `streaming`; one-shot sessions never fire this. The refresh itself goes through the same provider path as the real request, so `before_provider_request` and `after_provider_response` fire for it too; a replacement payload must stay byte-identical to the real one for the refresh to hit the cache.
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

`before_agent_start` prepares policy for an ordinary prompt and for each steering or follow-up batch containing user work when that batch is actually dequeued (`reason: "prompt"`). It is not an enqueue notification: a live batch can fire it without another `agent_start`. Queue peeks, provider retries inside the turn, tool-only iterations, and agent messages that join a prepared run do not fire it. Explicit synthetic prompts retain their ordinary prompt lifecycle. Reviving a parked subagent (for a wake, a message, or just to focus it) fires it once after `session_start` with `reason: "revive"`, an empty `prompt`, and its result discarded, so an extension can register again what it registered at the subagent's first prompt; handlers doing per-prompt work (recall, classification, logging) should return early for `reason: "revive"`, since the revive waits on them.

A run that no prompt starts prepares with `reason: "wake"` and an empty `prompt`: a custom message from an extension or agent that triggers a turn, a peer's message, a background result, agent messages alone that start a run, and a continuation after its prepared turn ended, such as a manual Retry or Resume. Only the returned system prompt applies; a returned `message` is ignored, and no memory is recalled for it. Return the same system prompt for a wake as for a prompt, or the provider's prompt cache is missed at each change between them. A wake's system prompt does not apply when its turn does not start: after an abort, a session change, or when another run takes the agent during the preparation, which then takes the message under its own system prompt.

For queued batches, `prompt` contains the already-transformed text of every selected user message, joined with two newlines between messages; text blocks within a message are concatenated. `images` contains their already-normalized images in delivery order. Hidden agent-attributed companions are excluded from these event inputs but remain in the delivered batch. Input hooks, commands, templates, and original attachment preprocessing are not rerun.

Handlers chain from the current base system prompt. Their final override governs the next provider request and its continuations until another prompt, user-containing batch or wake prepares policy. Overrides remain complete replacements, including strings or arrays unrelated to the base; the host never infers or rebases text patches. Returned custom messages are appended once after the original batch; originals retain their order, identity, attribution, and metadata. Host application of results is cancelled if the turn is aborted or the session or queue ownership changes while handlers are pending. An abort also ends the host's wait for a handler that is still pending.

A handler may set `replaceSystemPromptPrefix: true` with its `systemPrompt` to replace the leading policy on a prefix-bound model (one that binds its reasoning to the prompt prefix) of the OpenAI Responses, Azure OpenAI Responses or OpenAI Codex APIs. When the final override differs from the previous run's and the last handler that set `systemPrompt` opted in, the session records the replacement on the branch. Later requests to such a model replay no reasoning from the replies before it, also after a resume, and so do side requests such as remote compaction, `/btw` and handoff. Those requests keep the previous response ID they were built with: a `before_provider_request` hook that adds one, swaps it for another or removes it makes the request fail. An unchanged override records nothing. A run whose final override did not opt in records no new replacement, but the newest one stays in effect: the replies before it still replay no reasoning. Returning no `systemPrompt` cannot opt in, so to opt in to a return to the base prompt, a handler returns `event.systemPrompt` with the flag.

An OpenAI Responses model that takes the system prompt as `developer` items (the GPT-6.2 class) otherwise keeps the prompt its session first sent until a compaction, also after a restart, and is told a change in a notice. The opt-in is the exception. When the final override differs from the prompt the model was last sent, the next request goes out in full with the override as its leading items: it carries the visible conversation, but no reasoning, no response ID and no prompt notice from before. An override equal to the prompt the model was sent changes nothing. While a changed base prompt waits, `event.systemPrompt` is the prompt the session sends, not the waiting one; a replacement takes the waiting change with it, and the handlers then run again over the new base.

An opaque OpenAI compaction made under the old prompt is read no more by that model: the session marks it (`retiredFor` in the entry's `openaiRemoteCompaction`) and sends the history behind it, summarized first where it does not fit. Input that joins a run whose context starts with such a compaction is told the change, and the next run replaces the prompt.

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

- `tool_call` (pre-exec, may block, revise the tool's execution `input`, return passive `additionalContext`, or set an execution `deadlineMs`; for model-issued calls it fires at arg-prep time in the agent loop, so a revision is revalidated and seen by the batch's effect ordering, execution events, the persisted assistant message, and the approval gate alike; passive context from non-blocking handlers is delivered after the batch's tool results in assistant call order, before the next provider request)
- `tool_result` (post-exec, may patch content/details/isError or return passive `additionalContext`; result context is delivered outside the tool output even when `event.isError` is true, so a failure-specific handler can guide the next model step)
- `tool_call_final` (veto only, after input rewrites and host approval, before dispatch). A handler may return `{ block: true, reason }` but cannot revise the call or grant permission. Each handler receives its own copy of the effective `input` with named secrets masked, the call IDs, `toolName` and `masked` (whether `input` shows placeholders for named secrets the tool receives). For the approval mode, call `ctx.getApprovalMode()`. Calls denied earlier never reach this event. Registering it disables speculative task launch. Check `pi.supportsFinalToolCall` before relying on this event on older hosts.
  - Like `tool_call`, the check covers calls OMP dispatches through a registered tool. Actions OMP performs itself, such as Cursor's native file delete, do not reach it. If an extension replaces a built-in tool and delegates to the original through `ctx.invokeTool`, OMP does not run `tool_call_final` again on the arguments the replacement passes to the built-in.
- `tool_execution_start` / `tool_execution_update` / `tool_execution_end` (observability)
- `tool_approval_requested` / `tool_approval_resolved` (emitted only when an approval handler is registered and a tool call waits for approval: by `wrapper.ts` for the interactive gate, and by the ACP permission gate while `session/request_permission` is pending, without awaiting handlers before the client dialog opens or before an approved call runs; see [Answering tool approvals](#answering-tool-approvals))

`tool_call` and `tool_result` identify the call with `toolCallId`. When a JS or Python eval cell or kernel-defined tool calls a session tool, both events also carry `parentToolCallId`: the ID of the invocation that made the nested call, not the ID of the eval that defined the tool. Direct calls omit this field.

`tool_result` is middleware-style: handlers run in extension order and each sees prior modifications. Distinct non-blank `additionalContext` from every handler is preserved in registration order (repeats, compared ignoring surrounding whitespace, are dropped) and delivered before that call's `tool_call` context.

### Answering tool approvals

An extension can answer the approval prompts a user would otherwise answer at the host, for example to relay them to a phone:

- `tool_approval_requested` carries the rendered `prompt` (`full`, `compact`, the `session` label when the call can be approved for the session, and `always-ask-cached` `grants`) and `safetyChecks`. To judge the call itself, read `input` and `masked` (as in `tool_call_final`; an eval prelude's `input` is any JSON value) and `source`, what raised the prompt: the approval `mode`, a `tool` or `user` policy, or a `restriction`. Requests only the ACP client can answer carry none of the three. Answer with `ctx.resolveToolApproval(event.approvalId, answer)`. `session` and grant answers have the same effect as in the dialog: a session approval, or a grant recorded for the session or (`always: true`) across sessions.
- The first answer wins. The host's dialog stays open alongside the extension; when the extension answers first the dialog closes and the host shows a notice, and a later `resolveToolApproval` call returns `false`. `tool_approval_resolved` reports `by: "local" | "extension"` (`local` also covers aborts and headless refusals), and the session journal's `tool_approval_resolved` entry records the same `by`.
- Pass `{ reason }` as the third argument to explain the answer. `tool_approval_resolved` and the journal report it as `reason`, and a denied call shows it to the model, with named secrets redacted.
- The dialog opens after every `tool_approval_requested` handler returns, so hand long work (a remote round-trip) off instead of awaiting it. A `resolveToolApproval` call made inside the handler answers before any dialog opens; the host still shows that an extension answered. The event carries the call's `signal`: when the call is aborted, the host stops waiting on handlers at once and the prompt closes, so a later `resolveToolApproval` returns `false`; pass the signal to remote work so it stops too. An answer that arrives while the turn is being aborted is discarded and the call takes the abort path. That holds even when `resolveToolApproval` returned `true`. Once `tool_approval_resolved` has reported an approval, a later abort does not rewrite it: `approved`, in the event and in the journal, reports the answer, and the call's tool result shows the abort.
- Extensions only race a dialog the user can see. `tool_approval_requested` reports `answerable: false`, and `resolveToolApproval` returns `false`, for hosts without a UI (print, JSON, `--no-ui`, where the call fails closed as before), for calls with provider safety checks, and for prompts raised by `tools.restrictedFolders`; only the host answers those.
- Answers are keyed by `approvalId`, which is unique within the runner; the provider's `toolCallId` is reported for information only, since concurrent agent loops sharing a runner (advisors) can reuse it. `tool_approval_resolved` carries the same id.
- `getPendingToolApprovals()` lists what is still open, for an extension that loaded or reconnected late. Each entry keeps its live `signal`, so remote work started from a listing stops when the call is aborted. Approvals an eval prelude asks for are reported, listed and answerable the same way as a tool's, with the prelude's name as `toolName`.

### Plan review lifecycle

- `plan_review_requested` reports an interactive plan review with its `reviewId`, session, title, plan path and content, plus the choices in display order. Choice ids are stable (`execute`, `compact`, `keep`, `refine`, `save`); labels may change, and `keep` carries the current token count measured against the context window of the tier selected when the review opened (moving the slider re-measures it; read `ctx.getPendingPlanReview()` for the current state). An extension can answer it with `ctx.resolvePlanReview(...)` while the terminal picker stays live; the first answer wins. `save` writes the plan under the default file name without opening the path prompt and leaves the review open, still answerable (it fires no `plan_review_resolved`). The overlay shows Refine only while the plan has comments; `refine` with `input.feedback` is accepted either way.
- An approval answered by an extension runs on the tier named by `input.role`, or the one currently selected in the overlay's model slider when `role` is omitted; `plan_review_requested` lists the selectable `tiers` (`role`, `provider`, `model`, and `thinkingLevel` when the role pins one; absent when fewer than two resolve). The approval executes the plan as it is at pick time: in-overlay edits if any, otherwise the plan file re-read from disk. That can differ from the reported `planContent`; an extension may write the plan file before answering to execute its own revision.
- Tier order follows the configured role cycle, not the selected tier. The slider initially selects `default` when available; a remote `input.role` updates the displayed tier and commits the answer, preventing later terminal input from changing it.
- `plan_review_resolved` reports how that review closed, with the selected choice id (or `undefined` when dismissed or cancelled by a session switch, a replacement review, or shutdown) and `by: "local" | "extension"`. An operator answering the host's mirrored picker from a writable collab guest counts as `"local"`, not an extension answer. The event fires when the overlay actually closes, after every `plan_review_requested` handler has returned, so `plan_review_requested` handlers should hand off long work (a remote round-trip, a `ctx.ui` dialog) instead of awaiting it.

### Mode lifecycle

- `mode_changed` reports `{ previous, state }` (the `ctx.sessionModes.getState()` shape) after a built-in mode change commits, whatever caused it: `ctx.sessionModes.set()`, a slash command, the goal tool, automatic goal completion, or session restore. A session switch reports once, after it settles, with the destination's restored modes. Goal token/time accounting is not part of the state, so it never fires the event. A handler may call `ctx.sessionModes.set()`; a call made while another transition is still running returns `busy` instead of waiting.

### Agent view lifecycle

- `agent_view_changed` reports `{ agentId, previousAgentId, sessionId }` when the interactive TUI switches the session it shows: focusing a subagent, hopping to another one (including its parent), or returning to the main session (explicitly, or because the focused agent was parked, aborted, or removed). `agentId`/`previousAgentId` are `undefined` for the main session, and `sessionId` is the id of the session now shown. It fires on the main session's extensions once the new view is attached, never for a focus request that is superseded or fails, and only in the interactive TUI. Use it to re-scope `ctx.ui.setStatus` content to the agent on screen.

### Subagent lifecycle

- `before_subagent_spawn` → `{ model?: string | string[]; block?: boolean; reason?: string; note?: string }`. Fires in the parent session exactly once per spawned child (`task`, eval `agent()`, workpool workers), at dispatch before the child resolves its model — never during a frontend's validation preflight, so stateful routers (round-robin, quota) advance once per child. The event carries `agent`, `invocationKind`, `modelRole` (the pre-expansion role alias, when any), the expanded `patterns` core would use, and an optional stable `spawnKey`; children dispatched by the `task` tool also carry `parentToolCallId` (that `task` call's id) and `itemIndex` (the item's position in `tasks[]`, 0 for the flat shape), so a decision made in `tool_call` can be matched to exactly its spawn. A returned `model` replaces the spawn's attempt-ordered patterns while keeping the role identity, so the remaining entries become the child's retry fallback chain; handlers run in extension order and the last returned `model` wins, along with its `note`, which the task UI shows as the spawn's routing reason on live, async, and settled rows. `block: true` refuses the spawn with `reason`. Cancelling the spawn releases an awaiting handler (its result is discarded and pending `ctx.ui` dialogs close) instead of holding the spawn until the handler timeout.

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

Lets an extension contribute skill folders. It is sent once after `session_start`, in every session and subagent, and again after `/reload`, `/move` or any other working-directory change, a plugin enabled or disabled in the settings, and a change of the configured extension sources or of the skill and command discovery settings. A switch to another session in the same directory does not send it: the session keeps the skills it has. An extension that the TUI loads after its composer gets its own startup event once it is loaded.

Payload: `{ cwd: string; reason: "startup" | "reload" }`. A handler may return `{ skillPaths?: string[]; promptPaths?: string[]; themePaths?: string[] }`. Only `skillPaths` has a consumer; `promptPaths` and `themePaths` are collected and not acted on. Other skill rescans (`manage_skill`, `/skills install`, `/skills update`) reuse the folders of the last event. A handler that throws, runs into the handler timeout or returns a field that is no list of strings is reported as an extension error, and the other handlers' folders stay.

```ts
pi.on("resources_discover", () => {
	return { skillPaths: [path.join(myExtensionDir, "skills")] };
});
```

Each folder is scanned like an entry of `skills.customDirectories`, after those: `ignoredSkills`, `includeSkills` and `disabledExtensions` apply, a file already loaded is not loaded twice, and of two skills with one name the user's custom directory keeps the bare name (see [Collision and duplicate handling](./skills.md#collision-and-duplicate-handling)).

A subagent inherits its parent's skills and merges what its own extensions contribute; a skill name the parent hid stays hidden. A task agent's `skills` allowlist and an SDK caller's fixed `skills` list stay as they are, though the event is still sent.

What a `session_start` or `resources_discover` handler sends with `sendMessage` or `sendUserMessage` waits until the returned folders have joined the session's skills, so a turn it starts sees them. In the TUI, what it sends at startup also waits until the session is on screen and takes input. Do not await `sendUserMessage` in these handlers: it settles only after they have returned. Print mode, subagents and the SDK's `initializeExtensions` wait for such a turn to end; the TUI, RPC, ACP and a reload do not.

## Tool authoring details

`registerTool` uses `ToolDefinition` from `types.ts`. Its `parameters` field accepts omptype schemas; the injected TypeBox compatibility shim remains available for legacy extensions.

For tools mounted as shell commands after `cd`, a top-level string property marked `"x-omp-path": "cwd"` receives the shell's working directory when omitted; mark it only when the tool resolves its relative paths against that property. If a top-level JSON Schema property such as `path` refers to a remote repository rather than a local filesystem, give it `"x-omp-path": false` to exempt it from the shell's working-directory check.

Prefer registration in the factory, but tools discovered later (for example in
`session_start`) are also mounted into the live registry. Registrations made
inside a dispatched event handler are flushed before that handler completes;
`await pi.setActiveTools(...)` also waits for pending registration. Restricted
sessions do not admit extension tools, including late registrations, unless the
host sets `allowRestrictedExtensionTools: true`; admitted tools (and same-name
overrides) start active only when the host's `toolNames` names them. Host-RPC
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
returns an error. Within one call, the tool's own context (including tools run as commands inside a nested `bash` call) comes before `tool_call` handler context.
Calls Cursor executes on its exec channel deliver context after their buffered results, on the next
provider request.

### Bounding a tool call's execution time

A `tool_call` handler can return `deadlineMs` to end a call that runs too long:

```ts
pi.on("tool_call", async () => ({ deadlineMs: 15 * 60_000 }));
```

`deadlineMs` is a positive, finite number of milliseconds; other values are ignored. When several
handlers set it, the smallest applies. Without one, the tool has no execution deadline.

The clock starts when the tool executes, not while it waits to start, and pauses while the approval
gate waits for a person. At the deadline OMP aborts the call's signal and stops waiting even if the
tool ignores it. The call ends with one error result naming the deadline; later results, updates
and passive context from the tool are discarded. Earlier passive context stays. A model-issued
call then proceeds to the next model request. For a dispatch outside the loop, such as a mounted
tool command inside `bash` or a Cursor exec-channel call, the wrapper enforces the deadline and the
enclosing call receives the error.

Aborting is a request: a tool that ignores it can keep running and producing side effects. A
JavaScript timer cannot interrupt synchronous code that blocks the event loop.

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
		// optional: pi-tui nodes, a { render(width) } rows object, or undefined
	},
	renderResult(result, options, theme, args) {
		// optional: same contract as renderCall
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
- `renderCall`, `renderResult`: pi-tui nodes or rows (see [Tool call/result renderer](#tool-callresult-renderer)).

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

On Linux, a file that the agent cannot inspect needs a privileged handler with
`checkLocks`. Set this optional property on the registered function. It receives
the same resolved destination and extension context as the write handler. Run
`assertNotHeldOpen` from `@oh-my-pi/pi-utils/held-file` in the privileged writer's
context. The helper checks both POSIX and open-file-description locks without
truncating the file. Return `true` after that check succeeds or `false` for a
confirmed lock. If the guard reports `kind: "unknown"` or `"probe-denied"`,
throw the original error. The core rejects a confirmed lock with
`HeldFileBusyError`, whose `code` is `EBUSY` and whose `path` is the checked
destination. A broker needs a successful check to write a path the agent
cannot inspect.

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
`true` wins, a throwing handler is logged and skipped, and the original error is
rethrown if no handler succeeds. The lock guard runs whether or not a handler is registered.

- **`ENOENT` is never diverted.** Nothing is created on the way to an unlink, so a
  missing file genuinely is missing — `REM` turns it into a not-found error.
- **A handler must unlink, never remove recursively.** `unlink` on a directory reports
  `EPERM` on macOS, which is indistinguishable from a sandbox denial by error code
  alone, so the seam `lstat`s the target and refuses to divert a directory.
  `req.confirmedFile` is `true` only when the agent itself sees a regular file;
  a final symlink is not followed and reports `false`.
- **An uninspectable target requires `checkLocks`.** Set this optional property
  on the delete handler, just as for a writer. In the privileged context, use
  `lstat` on the given path without following the final component, then run
  `assertNotHeldOpen` if it is a regular file. Return `true` only when the target
  can be safely unlinked, `false` for a confirmed lock, or throw when the check
  cannot establish safety. An unchecked handler cannot remove the target.

**Registering for deletes is deliberately separate from registering for writes.** A
write handler brokers `req.content` to `req.dst`; if a delete request reached it, the
missing content invites brokering an empty write and _truncating_ the file that was
meant to be removed. A write-only handler therefore never sees a delete.

Two lifecycle constraints, which apply to both seams:

- **Register the first handler for each seam during extension load** (from the
  default factory). The runner installs the seam when it initializes or adds the
  loaded extension. The installed seam also sees handlers added later. The
  runner builds `ctx` for each fallback request so a handler sees the current
  workspace and UI.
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

### Interactive mode (`extension-ui-controller.ts`)

Supported:

- dialogs: `select`, `confirm`, `input` (honors `ExtensionUIDialogOptions.secret` by masking typed characters as bullets), `editor`, optional `askDialog`, optional `searchSelect` (a selector over options a source fetches as the user types, with "Load more…" paging; call the `searchSelect(ui, title, source)` helper, which falls back to `select` plus an `input` search step on hosts without it, such as RPC and ACP)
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

`ctx.ui.composer` holds the [composer hooks](#composer-hooks): key handlers,
decorations, a submit transform and the shape. They replace the removed
`setEditorComponent`/`getEditorComponent`.
`setWidget` shows a widget above or below the editor (`placement: "aboveEditor" |
"belowEditor"`): string arrays show up to 10 content lines plus a truncation notice;
a factory `(ui, theme) => …` returns pi-tui nodes or a rows object. Pass `undefined`
to remove a widget; setting a key again replaces it in place. Widgets and
`onTerminalInput` listeners belong to the conversation: `/new`, `/resume` and
`ctx.newSession`/`ctx.switchSession` remove them, so register them again in a
`session_switch` handler. Forks and branches keep them.
`custom(factory, options)` shows the factory's view with keyboard focus until it
calls `done`: one root node (it takes focus, so handle keys with its `onKey`) or a
rows object (keys and pastes arrive at its `handleInput` as raw input).
`{ overlay: true }` draws it over the transcript, `fullscreen: true` on the
alternate screen; `onHandle` receives `{ closed, close(), isFocused() }`
(`isFocused()` is true while keyboard focus is on the overlay or a node inside it). The factory's `ui`
argument offers `requestRender()` (repaint rows objects), `size()` and
`suspend(run)` (hand the terminal to an external editor while `run` settles).

#### Launching terminal commands

`ctx.ui.openTerminal(request)` is available only in the interactive TUI. It creates a
multiplexer pane or provider-native group (a tmux window, Zellij/Herdr/Orca tab, or CMUX
workspace—not an OS window) and returns the reported native ID, plus a `warning` when
the provider started the command but could not show it where requested. RPC, ACP,
print, and headless contexts do not provide this optional method. The request type and
supported provider set derive from canonical launch capabilities: tmux, Zellij,
Herdr, CMUX, and Orca are supported; screen and wmux remain recognized by the
multiplexer taxonomy but are currently unsupported.

Provider-specific session detection is centralized in the pi-tui terminal driver,
`@oh-my-pi/pi-tui/driver/mux/detect` (`MultiplexerId` names every recognized
multiplexer). `hasMultiplexerSession(provider, env)` checks explicit session markers,
while `classifyMultiplexer(env)` names the multiplexer hosting the process: session
markers first, then a `tmux`/`screen` `TERM` fallback, then outer applications such as
Orca, so a multiplexer running inside Orca wins. `insideMultiplexer(env)` is true only
when the classified multiplexer owns the screen grid; Orca keeps the direct-terminal
render path. A classified multiplexer does not prove that a nested provider session or
a native pane ID exists. Every function takes the environment explicitly (pass
`Bun.env` for the current process).

The TUI host injects this capability; extensions do not need to import dispatcher
code to use it.

Built-in OMP callers can pass `detectTerminalLaunchMultiplexer(env)` (the classified
multiplexer, else Herdr in a Herdr desktop terminal) to
`getTerminalLaunchPlacement(...)` for support and presentation metadata or as the
first argument to `createDefaultTerminalLaunchRequest(...)` for a validated
provider-default request. The factory also takes a placement, command argv, cwd, and
optional shell confirmation. These helpers are exported by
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
- In a Herdr desktop app terminal (herdr-core, `HC_TERMINAL_ID`, no `HERDR_*`
  pane identity), Herdr launches go through `hc` instead. Pane placement targets a
  herdr-core terminal address and joins its tab, defaulting to `HC_TERMINAL_ID`;
  tab placement targets a Herdr space ID and defaults to the calling terminal's
  space. Both read the `herdr.space`/`herdr.tab` labels with `hc get` and label the
  new terminal with them; the app chooses its position, so `direction`, `focus`,
  and `label` are rejected, as are another machine's `machine/id` targets.
  `detectTerminalLaunchMultiplexer(env)` resolves such a terminal to Herdr, while
  `classifyMultiplexer(env)` stays null there (the TUI renders it as a direct terminal).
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
Herdr requests take no `shellGrammar`. In a Herdr desktop terminal the same line is
typed with `hc send` into a new shell started by `hc run --bg --no-parent`, so the
command gets the user's shell environment rather than the core's; `result.id` is the
new terminal's address. Herdr launches are rejected on Windows.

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
- `getEditorText` returns `""`; `composer` is absent
- `setFooter`, `setHeader`, `addAutocompleteProvider`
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

1. Persist with `pi.appendEntry("com.example.my-extension.state", data)`. The `customType` namespace is global: use a package- or reverse-domain-qualified value and avoid the core-reserved values in the [`custom` session-entry reference](./session.md#custom).
2. Rebuild state from `ctx.sessionManager.getBranch()` on `session_start`, `session_branch`, `session_tree`.
3. Keep tool result `details` structured when state should be visible/reconstructible from tool result history.

Entries before the latest compaction, and entries off the current branch (which `getEntries()` returns too), keep their large values (message content, tool `details`, summaries) out of memory and read them on access. So rebuilding from types, roles, ids, timestamps, `stopReason`, `toolCallId` and your extension's own `custom` data reads nothing back, while a large value of an older entry is read back when you touch it ([cold store](./session.md#older-entry-bodies-the-cold-store)). Never change an entry object you read: values read from an older entry are frozen (a write into them throws), and a change made in place is not persisted.

`ctx.sessionManager.getModelBranch()` returns the active branch with its branch-local edits applied. A shake, and the stale-result prune that runs each turn, append such an edit instead of changing an entry: a tool result, thinking block, image or other block they drop or shorten keeps its original in `getBranch()`, and holds what the model gets in its place in `getModelBranch()`. It is still the whole branch: it lists the entries before the newest compaction's kept start (its `firstKeptEntryId`) and before the newest `/clear` (a `reset_boundary` entry), which the model no longer has, so to ask whether the model still holds something, look only after that boundary. The changes omp makes to each request as it sends it (image eviction, `context` handlers, masking) are not applied. omp builds the next request from the entries it returns: never change them. Rebuild state and show history from `getBranch()`.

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

Extensions draw with `@oh-my-pi/pi-tui`, the same UI library omp's own screens use. Every renderer and custom view returns an **extension render**:

- **pi-tui nodes**: JSX (a `.tsx` file starting with `/** @jsxImportSource @oh-my-pi/pi-tui */`), node objects, strings, arrays or accessors. Lowercase tags are TSP node kinds (`col`, `row`, `text`, `md`, `code`, `card`, `spinner`, …); a Tern terminal draws them natively and the terminal paints them. Signals (`signal`, `computed`) make them live: a node repaints when a signal it read changes.
- **a rows object** `{ render(width): string[] }`, the escape hatch for row renderers: drawn as a `canvas` node (a `rows` node in Tern). Rows wider than `width` are cut. It repaints when its host redraws it (`ui.requestRender()` in factories that receive a `ui`, after each input it handles in `ctx.ui.custom`). Optional `isTranscriptBlockCompact()`, `handleInput(data)` and `dispose()` keep their pi-tui meaning.
- **`undefined`** draws nothing (or the host's default, where one exists).

A renderer that throws, or returns anything else, is reported and draws nothing; rows that throw while painting draw one error row.

Renderers receive the extension theme: pi-tui's `Theme` (`fg`, `bg`, `style(tokens, text)`, `symbols`, …) plus `bold`, `italic`, `underline`, `strikethrough` and `inverse`.

## Composer shape renderer

`registerComposerShape` adds an extension-owned composer shape to **Appearance → Composer Shape**: the chrome drawn around the composer's text rows. Register it from the extension factory.

```ts
import type { ComposerShape, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const dock: ComposerShape & { label: string } = {
	id: "acme-dock",
	label: "Acme Dock",
	description: "Prompt below a single rule",
	bottomBar: "full",
	bottomBarGap: true,
	sideBorders: false,
	gutter: "❯ ",
	paddingX: 0,
	sideWidth: () => 0,
	top: cx => cx.border(cx.box.horizontal.repeat(cx.width)),
	row: cx => [cx.gutter + cx.text + cx.pad],
};

export default function (pi: ExtensionAPI) {
	pi.registerComposerShape(dock);
}
```

A `ComposerShape` contains:

- `id`: the persisted `composer.shape` value. Use a package-qualified, non-empty, trimmed id. Built-in ids (`box`, `band`, `claude`, `pi`, `borderless`, `rule`, `field`, and `rail`) cannot be replaced. For collisions between extensions, the later registration wins. If the extension is unavailable while its id remains configured, the composer draws as `box`.
- `label` (required here) and `description`: the shape picker's copy.
- `statusAttachment`: where the top chrome carries the status line: `"top-border"`, `"top-band"` (a band row above the prompt) or `"top-rule-chip"` (a chip docked on the top rule); absent, none.
- `bottomBar`: the status bar under the composer: `"full"`, `"left"` or `"none"` (default); `bottomBarGap`: a blank row before it.
- `filled`: rows are filled with the composer surface.
- `sideBorders`: content rows carry side chrome with padding, so an end-of-row caret may take a padding cell.
- `gutter`: the prompt gutter before the first row (blanks before the others).
- `paddingX`: default padding inside the side chrome; `sideWidth(paddingX)`: cells the chrome takes on each side of a content row.
- `top(cx)` and `bottom(cx)`: one chrome row or `undefined`; `row(cx)`: return an array when its first row holds the text, or `{ rows, textRow }` to identify the text row by its zero-based index when adding chrome above it. For example, return `{ rows: [blankRow, inputRow], textRow: 1 }` to put a blank row above the input without moving the caret off the text.

Every chrome context has `width`, `paddingX`, `theme`, the rounded `box` glyphs, `border(text)` (the state-colored border), `accent(text)`, `surface(text)` (the composer surface, kept across the row's own resets) and, when the composer shows one, the pre-styled `status` content with its `width`. A row context adds the styled `text` (caret included), the `pad` blanks filling it to the content width, this row's `gutter`, `first`, `last` and `overflow` (cells an end-of-row caret took from the right chrome). Every row must occupy exactly `width` visible cells.

The built-in shapes in `packages/coding-agent/src/ui/styles/composer/shapes.ts` are the reference.

## Composer hooks

`ctx.ui.composer` (absent outside the interactive UI) hooks into the built-in composer:

```ts
pi.on("session_start", (_event, ctx) => {
	const composer = ctx.ui.composer;
	if (!composer) return;
	// Keys reach handlers before the composer's own bindings; true takes the key.
	composer.addKeyHandler(key => {
		if (key.id !== "ctrl+u") return false;
		ctx.ui.setEditorText("");
		return true;
	});
	// Style ranges of the draft (span style tokens), re-run on every edit.
	composer.addDecorator(text =>
		[...text.matchAll(/#\w+/g)].map(match => ({ from: match.index, to: match.index + match[0].length, s: "accent" })),
	);
	// Rewrite what is sent; undefined cancels the submission and keeps the draft.
	composer.setSubmitTransform(text => text.trim() || undefined);
	// Draw with a registered shape; undefined restores the user's choice.
	composer.setShape("acme-dock");
});
```

`addKeyHandler` and `addDecorator` return their removal. There is one submit transform: setting it replaces the previous one, `undefined` removes it.

The composer's Vim state, the same inputs the built-in `vim` status-line segment draws from, is readable too:

```ts
const composer = ctx.ui.composer;
const show = (state: ExtensionComposerVimState) =>
	ctx.ui.setStatus("vim", state.mode === null ? undefined : `${state.mode.toUpperCase()} ${state.pending}`);
// { mode: "insert" | "normal" | "visual" | "visual-line" | "replace" | null, pending: "2d", selectedLines: 0 }
if (composer) show(composer.vimState());
// Called on every change of mode, pending command (`2d`, `"a`) or Visual selection height (not for
// the current state); mode is null while Vim is off (`tui.vimMode`). Returns its removal.
const stop = composer?.onVimChange(show);
```

## Custom message renderer

```tsx
pi.registerMessageRenderer("my-type", (message, { expanded }, theme) => (
	<md text={expanded ? String(message.content) : "Collapsed note"} />
));
```

Used by interactive rendering when custom messages are displayed. The renderer is asked again whenever the message's expansion changes; `undefined` or a throw keeps the default card.

### Compact rows

A rows object may implement `isTranscriptBlockCompact(): boolean`. While it returns `true`, the message packs against neighboring compact blocks. The terminal draws no blank row between them, and Tern shows the run as one block without gaps. Empty or hidden blocks between two compact ones keep the run going.

```ts
pi.registerMessageRenderer("status", message => ({
	render: width => [String(message.content).slice(0, width)],
	isTranscriptBlockCompact: () => true,
}));
```

The transcript reads the answer when it draws the block, again on each redraw (an expansion change, a rerender). In a plain terminal, rows in scrollback never change. If a compact message has already scrolled out and the block after it stops being compact, the blank row appears above that block in the live area. A blank row already in scrollback stays, even if the blocks around it pack later.

## Assistant thinking renderer

```tsx
pi.registerAssistantThinkingRenderer(context => (
	<text spans={[{ t: `thinking chars: ${context.text.length}`, s: "dim" }]} />
));
```

Used by interactive rendering to add display-only supplemental UI below each visible assistant thinking block. The renderer receives the already-visible thinking text, content/thinking indexes, theme, and a `requestRender()` callback for async renderers. All registered renderers that return something are appended in registration order. Renderers must not mutate messages; the original thinking block remains the provider/session source of truth.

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
  - `{ type: "message", id, message }` for a session message drawn as its own block: `custom` messages with `customType` `advisor`, `skill-prompt`, `lsp-late-diagnostic`, `async-result` (background job completions), `async-notify` (output a running background job or service reports) and `launch-completion` (supervised process exits), and user `!`/`$` runs (`bashExecution`, `pythonExecution`). `id` is `String(message.timestamp)`, the same live and after a resume; messages recorded in the same millisecond share it, as they share `rerenderMessage`'s timestamp. A `!`/`$` run still going has a provisional message and id; it is asked again with the recorded message once the session records the run.
  - `{ type: "event", id, event }` for a TTSR rule hit (`ttsr_triggered`) or an incomplete-todo reminder (`todo_reminder`), shaped like the extension event of the same type. These exist only in the session that raised them; `id` is unique within the process.

  `args`, `result`, `message` and `event` are not copies: they are the live objects omp draws the block from, often the session's own message data, so never mutate them.
- **Answers.** `undefined` defers to the next presenter. `"full"` is omp's own drawing. `"hidden"` draws nothing, as `display.toolActivity: hidden` does. `"compact"` is one row of omp's own summary. A tool call no presenter answers for draws as `display.toolActivity` says: under `concise`, one activity row (time, status, tool, intent). `{ compact: { label, rows } }` replaces that row's text with `label` and adds one row per entry of `rows` below it; both take `TspText` (a string or theme-token spans). Presenters answer synchronously and run while the transcript draws, so keep them cheap: any other value (a misspelt mode, the Promise of an `async` presenter) draws the block in full and is reported like a throw.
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
- **Fallback.** `ctx.ui.getLinkClicksAvailable()` is true only while claimed links can be picked: interactive mode with `extensionRenderers.assistantText` on, and either Tern's native view listing its `links` feature or, in a plain terminal, the hint key bound or `tui.mouse` on. A subagent's copy of the extension gets the same answer, since its links are picked on the same screen. Changing the setting, `tui.mouse` while the hint key is unbound, Tern's native view opening or closing, Tern gaining or dropping `links`, or suspending or resuming an extension (a live `disabledExtensions` edit) re-runs the assistant text renderers, so a renderer can check it on each call and draw content inline instead of behind a link nobody can pick.
- **Ownership.** Scheme names are case-insensitive and at least two characters long, so no scheme captures a Windows drive path such as `C:/notes.md`. When two extensions claim one scheme, the first loaded gets its clicks; a suspended extension's schemes are released until it resumes. Web, file and mail schemes (`http`, `https`, `file`, `mailto`, …) and omp's internal URL schemes (`local`, `skill`, `agent`, …) are reserved: claiming one throws and fails the extension's load. Only links omp draws itself are picked: a raw terminal hyperlink of a claimed scheme in tool output stays an ordinary hyperlink.
- **Registration.** Claim schemes in the extension's factory. A scheme claimed later (from `session_start` or another handler) is ignored until `extensionRenderers.assistantText` changes or an extension is suspended or resumed.
- **Tern.** When Tern lists its `links` feature, a click on a claimed link in its native view raises `link_activate` as in a plain terminal, and the hint key works there too. An older Tern draws such links as its own and does not route their clicks back; handle them there with a Tern plugin.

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

Provide `renderCall` / `renderResult` on `registerTool` definitions to draw a tool's call and result. Both return an extension render, drawn inside the custom-tool box (call first, then result):

```tsx
pi.registerTool({
	// …
	renderCall: (args, options, theme) => <text spans={[{ t: "search ", s: "toolTitle strong" }, { t: args.query }]} />,
	renderResult: (result, { expanded }) => ({
		render: width => (expanded ? result.content.map(part => ("text" in part ? part.text : "")) : ["done"]),
	}),
});
```

Nodes are drawn by the terminal and by Tern. Rows objects are drawn by the terminal only; Tern keeps the generic tool card for them. A hook returning `undefined` draws nothing for its phase; a hook that throws is reported, and when nothing else drew, the generic card shows. With `mergeCallAndResult`, only the result hook draws once a result exists.

## Migrating from pi-tui

`@oh-my-pi/pi-tui` was replaced by `@oh-my-pi/pi-tui`. This is a breaking change: an extension, hook or custom tool that imports `@oh-my-pi/pi-tui` (or the upstream `@mariozechner/pi-tui` / `@earendil-works/pi-tui`) fails to load with an error naming the import and this section. To port it:

| pi-tui | now |
| --- | --- |
| `Text`, `Container`, `Box`, `Spacer`, `Markdown` components | JSX nodes: `<text spans={…} />`, `<col>`, `<row>`, `<md text={…} />`, or a `{ render(width) }` rows object |
| a `Component` class (`render(width)`, `handleInput(data)`, `invalidate()`) | keep it as a rows object: drop the `implements Component` and the import |
| `tui.requestRender()` | `ui.requestRender()` for rows objects; nodes repaint from signals |
| `tui.terminal.columns` / `rows` | `ui.size()` |
| `tui.stop()` … `tui.start()` around an external program | `await ui.suspend(() => run())` |
| `ctx.ui.custom(…, { overlayOptions })` | `{ overlay: true, fullscreen? }`; positioning options are gone |
| `OverlayHandle` (`hide`, `setHidden`) | `{ closed, close() }` |
| `ctx.ui.setEditorComponent(factory)` / `CustomEditor` subclasses | `ctx.ui.composer` hooks: `addKeyHandler`, `addDecorator`, `setSubmitTransform`, `setShape` |
| `registerComposerShape({ label, style: ComposerStyle })` | `registerComposerShape(shape: ComposerShape)` |
| `describeCall` / `describeResult` (`NativeToolView`) | return nodes from `renderCall` / `renderResult` |
| `matchesKey(data, "ctrl+c")`, `Key.shift("p")` | key ids: `key.id === "ctrl+c"` in `onKey`, `"shift+p"` for shortcuts |
| `truncateToWidth`, `visibleWidth`, `wrapTextWithAnsi` | `truncate`, `visibleWidth`, `wrap` from `@oh-my-pi/pi-tui/text/width` |
| `theme` from `@oh-my-pi/pi-tui/theme` | the `theme` argument, `ctx.ui.theme`, or `currentTheme()` from `@oh-my-pi/pi-tui/theme/runtime` |
| `styledSpans`, `compactText`, `rowsText`, `formTheme`, `getSettingsListTheme` and the pi-tui component re-exports of the package root | `ansiSpans` for spans; draw the rest with nodes |

## Constraints and pitfalls

- Session actions are unavailable during extension load; registration methods, `getFlag`, and `exec` are available.
- If a `tool_call` or `tool_call_final` handler throws or times out, OMP blocks execution. Each handler gets `extensionHandlers.toolCallTimeoutMs` (default 30,000 ms), paused during extension UI waits.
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
